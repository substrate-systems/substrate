import { z } from "zod";
import { KEY_WATCHER_JOB, recordAlertTransition, storedTransitionId } from "./alert-receiver";
import { CLOUD_CELL_ID_PATTERN } from "./cloud-config";
import {
  createExomemWaitBudget,
  executeExomemSql,
  withExomemTransaction,
  type ExomemSql,
} from "./db";
import { exomemErrors, ExomemHostedError } from "./errors";
import { EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "./rate-limit";

export const BACKUP_GROWTH_MAX_BODY_BYTES = 256 * 1024;
const MAX_BATCHES = 20;
const PAGE_SIZE = 1000;
const LEASE_SECONDS = 15 * 60;
const MAX_SIGNED_BIGINT = BigInt("9223372036854775807");
let reportInFlight = false;

const cellId = z.string().regex(CLOUD_CELL_ID_PATTERN);
const byteCount = z
  .string()
  .refine((value) => /^(?:0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= MAX_SIGNED_BIGINT);
const observedThrough = z.iso
  .datetime({ offset: true })
  .regex(/T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/);
const report = {
  schema_version: z.literal(1),
  run_id: z.uuid().transform((value) => value.toLowerCase()),
};
const requestSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...report, action: z.literal("open") }),
  z.strictObject({ ...report, action: z.literal("active"), after: cellId.nullable() }),
  z.strictObject({
    ...report,
    action: z.literal("batch"),
    ordinal: z.number().int().min(1).max(MAX_BATCHES),
    observations: z
      .array(
        z.strictObject({
          cell_id: cellId,
          retained_bytes: byteCount,
          ceiling_bytes: byteCount.refine((value) => value !== "0"),
        })
      )
      .min(1)
      .max(PAGE_SIZE),
  }),
  z.strictObject({
    ...report,
    action: z.literal("accept"),
    batch_count: z.number().int().min(0).max(MAX_BATCHES),
    complete: z.boolean(),
    has_gaps: z.boolean(),
    resume_after: cellId.nullable(),
    observed_through: observedThrough,
  }),
]);

type GrowthRequest = z.output<typeof requestSchema>;
type GrowthWindow = {
  run_id: string | null;
  accepted_run_id: string | null;
  accepted_batch_count: number | null;
  scan_complete: boolean | null;
  scan_has_gaps: boolean;
  resume_after: string | null;
  crossed_count: number;
  live: boolean;
  through_in_window: boolean;
  same_through: boolean;
};

function windowClosed() {
  return new ExomemHostedError({
    code: "BACKUP_GROWTH_WINDOW_CLOSED",
    status: 409,
    message: "start the report with a fresh run ID",
  });
}

function reportConflict() {
  return new ExomemHostedError({
    code: "BACKUP_GROWTH_REPORT_CONFLICT",
    status: 409,
    message: "retry with the original payload and every declared batch",
  });
}

async function lockWindow(tx: ExomemSql, observedThrough: string | null): Promise<GrowthWindow> {
  // Refuse contention immediately. Read the database clock only while holding the lock.
  const { rows } = await tx`
    WITH locked AS MATERIALIZED (
      SELECT * FROM exomem_cloud_backup_growth_window WHERE singleton FOR UPDATE NOWAIT
    )
    SELECT *, checked_at < opened_at + make_interval(secs => ${LEASE_SECONDS}) AS live,
      ${observedThrough}::timestamptz BETWEEN opened_at - interval '30 seconds'
        AND checked_at + interval '30 seconds'
        AS through_in_window,
      ${observedThrough}::timestamptz = accepted_observed_through AS same_through
    FROM (SELECT *, clock_timestamp() AS checked_at FROM locked) AS checked
  `;
  return rows[0] as unknown as GrowthWindow;
}

async function openWindow(tx: ExomemSql, window: GrowthWindow, runId: string) {
  const committed = window.run_id === window.accepted_run_id;
  if (window.run_id === runId) {
    if (!window.live && !committed) throw windowClosed();
  } else {
    if (window.live && !committed) {
      throw new ExomemHostedError({
        code: "BACKUP_GROWTH_WINDOW_BUSY",
        status: 409,
        message: "retry when the current report completes or its lease expires",
        retryable: true,
      });
    }
    const claimed = await tx`
      INSERT INTO exomem_cloud_backup_growth_runs (run_id) VALUES (${runId})
      ON CONFLICT DO NOTHING RETURNING run_id
    `;
    if (claimed.rows.length === 0) throw windowClosed();
    await tx`DELETE FROM exomem_cloud_backup_growth_batches`;
    await tx`
      UPDATE exomem_cloud_backup_growth_window SET run_id = ${runId}, opened_at = clock_timestamp()
      WHERE singleton
    `;
  }
  return {
    success: true,
    resume_after: window.resume_after,
    prior_gaps: window.resume_after !== null && window.scan_has_gaps,
  };
}

async function activePage(tx: ExomemSql, after: string | null) {
  const { rows } = await tx`
    SELECT cell_id FROM exomem_cloud_backup_growth_state
    WHERE active AND cell_id > coalesce(${after}::text, '')
    ORDER BY cell_id LIMIT ${PAGE_SIZE + 1}
  `;
  const cells = rows.slice(0, PAGE_SIZE).map((row) => row.cell_id as string);
  return { success: true, cells, next_after: rows.length > PAGE_SIZE ? cells.at(-1)! : null };
}

async function stageBatch(
  tx: ExomemSql,
  input: Extract<GrowthRequest, { action: "batch" }>,
  committed: boolean
) {
  const cellIds = input.observations.map((observation) => observation.cell_id);
  if (new Set(cellIds).size !== cellIds.length) throw reportConflict();
  const body = JSON.stringify(input.observations);
  const existing = await tx`
    SELECT observations = ${body}::jsonb AS same
    FROM exomem_cloud_backup_growth_batches WHERE ordinal = ${input.ordinal}
  `;
  if (existing.rows.length > 0) {
    if (existing.rows[0].same !== true) throw reportConflict();
    return { success: true };
  }
  if (committed) throw windowClosed();
  const inserted = await tx`
    INSERT INTO exomem_cloud_backup_growth_batches (ordinal, observations)
    SELECT ${input.ordinal}, ${body}::jsonb
    WHERE NOT EXISTS (
      SELECT 1 FROM exomem_cloud_backup_growth_batches AS batch
      CROSS JOIN LATERAL jsonb_to_recordset(batch.observations) AS previous(cell_id text)
      WHERE previous.cell_id = ANY(${cellIds}::text[])
    )
    RETURNING ordinal
  `;
  if (inserted.rows.length === 0) throw reportConflict();
  return { success: true };
}

async function acceptReport(
  tx: ExomemSql,
  window: GrowthWindow,
  input: Extract<GrowthRequest, { action: "accept" }>
) {
  if (window.accepted_run_id === input.run_id) {
    if (
      !window.same_through ||
      window.accepted_batch_count !== input.batch_count ||
      window.scan_complete !== input.complete ||
      window.scan_has_gaps !== input.has_gaps ||
      window.resume_after !== input.resume_after
    )
      throw reportConflict();
    return { success: true, crossed_count: window.crossed_count };
  }
  if (window.run_id !== input.run_id || !window.live) throw windowClosed();
  if (!window.through_in_window) throw exomemErrors.invalidRequest();
  if (
    input.complete !== (input.resume_after === null && !input.has_gaps) ||
    (window.resume_after !== null && window.scan_has_gaps && !input.has_gaps)
  )
    throw reportConflict();
  const staged = await tx`
    SELECT count(*) = ${input.batch_count} AND coalesce(max(ordinal), 0) = ${input.batch_count} AS ready
    FROM exomem_cloud_backup_growth_batches
  `;
  if (staged.rows[0].ready !== true) throw reportConflict();

  // Accept up to 30 seconds of sender/receiver clock skew. Keep the reported timestamp
  // in the receipt and use the opening instant as the lower bound for each observation.
  const { rows } = await tx`
    WITH measured AS MATERIALIZED (
      SELECT measurement.*, retained_bytes > ceiling_bytes AS active, run_id,
        opened_at AS observed_from, greatest(opened_at, ${input.observed_through}::timestamptz) AS observed_through
      FROM exomem_cloud_backup_growth_batches AS batch
      CROSS JOIN LATERAL jsonb_to_recordset(batch.observations)
        AS measurement(cell_id text, retained_bytes bigint, ceiling_bytes bigint)
      CROSS JOIN exomem_cloud_backup_growth_window WHERE singleton
    ), applied AS (
      INSERT INTO exomem_cloud_backup_growth_state (
        cell_id, retained_bytes, ceiling_bytes, observed_from, observed_through, active
      )
      SELECT cell_id, retained_bytes, ceiling_bytes, observed_from, observed_through, active FROM measured
      ON CONFLICT (cell_id) DO UPDATE SET
        retained_bytes = excluded.retained_bytes,
        ceiling_bytes = excluded.ceiling_bytes,
        observed_from = excluded.observed_from,
        observed_through = excluded.observed_through,
        active = excluded.active
    ), crossings AS (
      INSERT INTO exomem_cloud_backup_growth_crossings (
        run_id, cell_id, retained_bytes, ceiling_bytes, observed_from, observed_through
      )
      SELECT measured.run_id, measured.cell_id, measured.retained_bytes, measured.ceiling_bytes,
        measured.observed_from, measured.observed_through
      FROM measured LEFT JOIN exomem_cloud_backup_growth_state AS before USING (cell_id)
      WHERE measured.active AND before.active IS DISTINCT FROM true
      RETURNING 1
    )
    SELECT count(*)::int AS crossed_count
    FROM crossings
  `;
  const crossedCount = rows[0].crossed_count as number;
  await tx`
    UPDATE exomem_cloud_backup_growth_window
    SET accepted_run_id = run_id, accepted_at = clock_timestamp(),
      accepted_batch_count = ${input.batch_count},
      scan_complete = ${input.complete}, scan_has_gaps = ${input.has_gaps}, resume_after = ${input.resume_after},
      accepted_observed_through = ${input.observed_through}, crossed_count = ${crossedCount}
    WHERE singleton
  `;
  if (crossedCount > 0) {
    await recordAlertTransition(
      {
        transitionId: storedTransitionId(KEY_WATCHER_JOB, `backup-growth:${input.run_id}`),
        job: KEY_WATCHER_JOB,
        // Each accepted run has a distinct summary and must pass normal repeat suppression.
        alert: `BACKUP_GROWTH:${input.run_id}:${crossedCount}`,
        active: true,
      },
      tx
    );
  }
  return { success: true, crossed_count: crossedCount };
}

export async function receiveBackupGrowth(payload: unknown) {
  if (reportInFlight) throw exomemErrors.capacityUnavailable();
  const validated = requestSchema.safeParse(payload);
  if (!validated.success) throw exomemErrors.invalidRequest();
  const input = validated.data;
  const signal = AbortSignal.timeout(8000);
  const budget = createExomemWaitBudget({
    lockTimeoutMs: 350,
    statementTimeoutMs: 4000,
    signal,
  });
  // All valid versions of the capability share one bucket, even across instances.
  const rule = EXOMEM_RATE_LIMITS.backupGrowthReports;
  reportInFlight = true;
  try {
    return await budget.run(async () => {
      if (!(await takeExomemRateLimit(rule, KEY_WATCHER_JOB))) {
        throw new ExomemHostedError({
          code: "RATE_LIMITED",
          status: 429,
          message: "retry the backup growth report after the rate window resets",
          retryable: true,
          retryAfterMs: rule.windowSeconds * 1000,
        });
      }
      return withExomemTransaction(async (tx) => {
        const window = await lockWindow(
          tx,
          input.action === "accept" ? input.observed_through : null
        );
        if (input.action === "open") return openWindow(tx, window, input.run_id);
        if (input.action === "accept") return acceptReport(tx, window, input);
        const committed = window.run_id === window.accepted_run_id;
        if (window.run_id !== input.run_id || (!window.live && !committed)) throw windowClosed();
        if (input.action === "batch") return stageBatch(tx, input, committed);
        if (committed) throw windowClosed();
        return activePage(tx, input.after);
      });
    });
  } catch (error) {
    if (budget.timedOut || signal.aborted) throw exomemErrors.capacityUnavailable();
    throw error;
  } finally {
    reportInFlight = false;
  }
}

/** The daily watcher check reclaims an expired stage even if no successor opens. */
export async function pruneExpiredBackupGrowthBatches(): Promise<void> {
  await executeExomemSql`
    WITH locked AS MATERIALIZED (
      SELECT run_id, accepted_run_id, opened_at
      FROM exomem_cloud_backup_growth_window WHERE singleton FOR UPDATE SKIP LOCKED
    )
    DELETE FROM exomem_cloud_backup_growth_batches USING locked
    WHERE locked.run_id IS DISTINCT FROM locked.accepted_run_id
      AND locked.opened_at + make_interval(secs => ${LEASE_SECONDS}) <= clock_timestamp()
  `;
}
