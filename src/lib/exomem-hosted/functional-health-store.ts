import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { CANARY_EMAIL_KINDS, type CanaryEmail } from "./health-canary";

// These components are the closed protocol in exomem-functional-health.
export const HealthComponent = z.enum(["control", "email", "memory"]);
export type HealthComponent = z.infer<typeof HealthComponent>;
const HealthProof = z
  .object({
    component: HealthComponent,
    runId: z.uuid(),
    startedAt: z.date(),
    checkedAt: z.date(),
    success: z.boolean(),
  })
  .refine((proof) => proof.startedAt <= proof.checkedAt);
export type HealthProof = z.infer<typeof HealthProof>;

let pool: Pool | null = null;

function healthPool(): Pool {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  pool = new Pool({
    connectionString,
    application_name: "exomem-functional-health",
    max: 2,
    connectionTimeoutMillis: 200,
    idleTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });
  pool.on("error", () => {
    /* Unreadable proofs become unavailable; pg discards the failed connection. */
  });
  return pool;
}

async function withHealthClient<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const started = performance.now();
  const client = await healthPool().connect();
  let discarded = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(
      () => {
        discarded = true;
        // Destroy the socket before returning, so a timed-out query cannot keep doing work.
        client.release(true);
        reject(new Error("HEALTH_DATABASE_DEADLINE"));
      },
      Math.max(1, 850 - (performance.now() - started))
    );
  });
  try {
    return await Promise.race([
      (async () => {
        await client.query("BEGIN");
        await client.query("SET LOCAL statement_timeout = 500");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      })(),
      deadline,
    ]);
  } catch (error) {
    if (!discarded) {
      discarded = true;
      client.release(true);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    if (!discarded) client.release();
  }
}

export async function readHealthProof(component: HealthComponent): Promise<HealthProof | null> {
  return withHealthClient(async (client) => {
    const { rows } = await client.query(
      `SELECT component, run_id AS "runId", started_at AS "startedAt",
              checked_at AS "checkedAt", success
       FROM exomem_health_proofs WHERE component = $1`,
      [HealthComponent.parse(component)]
    );
    if (!rows[0]) return null;
    const proof = HealthProof.safeParse(rows[0]);
    return proof.success ? proof.data : null;
  });
}

/** When the newest active alarm began, or null when none is active.
 *
 * A repeated report does not move the start of an alarm, so the time changes only when another alarm begins or ends.
 * Two alarms of a cell's deletion are left out: they are active for weeks in every deletion and ask for nothing. An
 * alarm email counts from its report: after it has waited for an hour, or during the first day when it was given up.
 * No column holds the time of the last attempt.
 *
 * Anyone can ask for this, so calls that arrive while the query runs share it. It takes one of the pool's two
 * connections at most, and leaves the other to the proofs. Nothing is kept after the query has ended.
 */
export function newestActiveAlarm(): Promise<Date | null> {
  alarmQuery ??= readNewestActiveAlarm().finally(() => {
    alarmQuery = null;
  });
  return alarmQuery;
}

let alarmQuery: Promise<Date | null> | null = null;

async function readNewestActiveAlarm(): Promise<Date | null> {
  return withHealthClient(async (client) => {
    const { rows } = await client.query<{ began: Date | null }>(
      `SELECT max(began) AS began
       FROM (
         SELECT min(report.received_at) AS began
         FROM exomem_hosted_alert_transitions AS report
         LEFT JOIN (
           SELECT job, alert, max(received_at) AS at
           FROM exomem_hosted_alert_transitions WHERE NOT active GROUP BY job, alert
         ) AS ended USING (job, alert)
         WHERE report.active
           AND (ended.at IS NULL OR report.received_at > ended.at)
           AND NOT (job = 'b2-key-watcher'
                    AND split_part(alert, ':', 1) IN ('CELL_DELETION_PENDING', 'CELL_DELETION_HIDDEN'))
         GROUP BY job, alert
         UNION ALL
         SELECT received_at FROM exomem_hosted_alert_transitions
         WHERE (notification_state = 'pending' AND received_at < now() - interval '1 hour')
            OR (notification_state = 'failed' AND received_at > now() - interval '1 day')
       ) AS alarms`
    );
    return rows[0].began;
  });
}

export async function saveHealthProof(proof: HealthProof): Promise<void> {
  HealthProof.parse(proof);
  await withHealthClient(async (client) => {
    if (proof.component === "memory") {
      await client.query("SELECT exomem_record_memory_health_proof($1, $2, $3, $4)", [
        proof.runId,
        proof.startedAt,
        proof.checkedAt,
        proof.success,
      ]);
      return;
    }
    await client.query(
      `INSERT INTO exomem_health_proofs (component, run_id, started_at, checked_at, success)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (component) DO UPDATE SET
         run_id = EXCLUDED.run_id, started_at = EXCLUDED.started_at,
         checked_at = EXCLUDED.checked_at, success = EXCLUDED.success
       -- Equal starts have no order, so a tied failure supersedes success.
       WHERE EXCLUDED.started_at > exomem_health_proofs.started_at
          OR (EXCLUDED.started_at = exomem_health_proofs.started_at
              AND exomem_health_proofs.success AND NOT EXCLUDED.success)`,
      [proof.component, proof.runId, proof.startedAt, proof.checkedAt, proof.success]
    );
  });
}

/**
 * Whether real email traffic has stalled, read through the health pool's own
 * bounded connection so a busy application pool cannot hide it. `overdue`:
 * some queued email (either outbox) has been ready but unsent for more than
 * `overdueSeconds`. `failedRecently`: some email failed in the last hour for a
 * reason that is not the provider refusing the request (a refusal ends one
 * waitlist email and is not a stall, and a start email whose code a newer request replaced is
 * the person asking again), or a sign-in link failed to send. The
 * two codes that end a sign-in link for being used, replaced or expired are
 * not one; any other code, including a new one, counts.
 *
 * `digestTier` is the monthly digest's send tier. Its rows wait for hours by
 * design and expire unsent past their month (the daily limit, OpenSpec change
 * send-monthly-whats-new-digest D4), so a digest is overdue only after a day
 * and one that expired is not a failure; every other tier and every other
 * digest failure still counts.
 */
export async function readEmailDeliveryStall(
  overdueSeconds: number,
  digestTier: number
): Promise<{ overdue: boolean; failedRecently: boolean }> {
  return withHealthClient(async (client) => {
    const { rows } = await client.query(
      `SELECT
         (EXISTS (SELECT 1 FROM exomem_email_outbox
                  WHERE state IN ('pending', 'leased')
                    AND ((send_tier <> $2 AND not_before < now() - make_interval(secs => $1))
                      OR (send_tier = $2 AND not_before < now() - interval '24 hours')))
          OR EXISTS (SELECT 1 FROM exomem_access_delivery_outbox
                     WHERE state IN ('pending', 'leased')
                       AND next_attempt_at < now() - make_interval(secs => $1))) AS overdue,
         (EXISTS (SELECT 1 FROM exomem_email_outbox
                  WHERE state = 'failed'
                    AND updated_at > now() - interval '1 hour'
                    AND last_error_code IS DISTINCT FROM 'EMAIL_REFUSED'
                    AND last_error_code IS DISTINCT FROM 'EMAIL_CODE_REPLACED'
                    AND NOT (send_tier = $2 AND last_error_code IS NOT DISTINCT FROM 'EMAIL_EXPIRED'))
          OR EXISTS (SELECT 1 FROM exomem_access_delivery_outbox
                     WHERE state = 'failed'
                       AND updated_at > now() - interval '1 hour'
                       AND (last_error_code IS NULL
                            OR last_error_code NOT IN ('SUPERSEDED_MAGIC_LINK', 'ACCESS_TOKEN_UNAVAILABLE')))
         ) AS failed_recently`,
      [overdueSeconds, digestTier]
    );
    return {
      overdue: rows[0]?.overdue === true,
      failedRecently: rows[0]?.failed_recently === true,
    };
  });
}

const CANARY_EMAIL_COLUMNS = `o.id, o.kind, o.state, o.created_at AS "createdAt",
              COALESCE(o.due_at, o.created_at) AS "dueAt", o.sent_at AS "sentAt",
              o.provider_message_id AS "providerMessageId",
              (SELECT min(e.occurred_at) FROM exomem_email_provider_events AS e
                WHERE e.provider_message_id = o.provider_message_id
                  AND e.event = 'delivered') AS "deliveredAt"`;

/**
 * The canary's newest email that is at least `minAgeSeconds` old, with the time
 * of the provider's earliest `delivered` event for it, or `null` when it has
 * none. Read through the health pool, like the stall check. The canary's rows
 * are the ones with its address, a few dozen a day, found through the outbox's
 * recipient index.
 */
export async function readLatestCanaryEmail(
  recipient: string,
  minAgeSeconds: number
): Promise<CanaryEmail | null> {
  return withHealthClient(async (client) => {
    const { rows } = await client.query(
      `SELECT ${CANARY_EMAIL_COLUMNS}
       FROM exomem_email_outbox AS o
       WHERE o.recipient = $1 AND o.kind = ANY($2::text[])
         AND o.created_at <= now() - make_interval(secs => $3)
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT 1`,
      [recipient, [...CANARY_EMAIL_KINDS], minAgeSeconds]
    );
    return (rows[0] as CanaryEmail | undefined) ?? null;
  });
}

/** One canary email by its outbox id, as `readLatestCanaryEmail` reads it. */
export async function readCanaryEmail(emailId: string): Promise<CanaryEmail | null> {
  return withHealthClient(async (client) => {
    const { rows } = await client.query(
      `SELECT ${CANARY_EMAIL_COLUMNS} FROM exomem_email_outbox AS o WHERE o.id = $1`,
      [emailId]
    );
    return (rows[0] as CanaryEmail | undefined) ?? null;
  });
}

export async function proveControlRoundTrip(): Promise<boolean> {
  const nonce = randomUUID();
  return withHealthClient(async (client) => {
    // A temporary row proves separate write/read operations without retaining synthetic content.
    await client.query("CREATE TEMP TABLE exomem_health_round_trip (nonce text) ON COMMIT DROP");
    await client.query("INSERT INTO exomem_health_round_trip VALUES ($1)", [nonce]);
    const { rows } = await client.query("SELECT nonce FROM exomem_health_round_trip");
    return rows.length === 1 && rows[0].nonce === nonce;
  });
}

export async function closeHealthProofPool(): Promise<void> {
  const current = pool;
  pool = null;
  await current?.end();
}
