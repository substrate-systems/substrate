import { z } from "zod";
import { cloudRestorePreview } from "../exomem/cloud-restore-contract";
import { createExomemWaitBudget, executeExomemSql, withExomemTransaction } from "./db";
import { exomemErrors, ExomemHostedError } from "./errors";

const PREVIEW_SECONDS = 300;
const requestSchema = z.discriminatedUnion("action", [
  cloudRestorePreview,
  z.strictObject({ action: z.literal("confirm"), id: z.uuid() }),
  z.strictObject({ action: z.literal("cancel"), id: z.uuid() }),
]);

const unavailable = () =>
  new ExomemHostedError({
    code: "RESTORE_REQUEST_UNAVAILABLE",
    status: 409,
    message: "Read the backup and destination again, then create a new restore preview.",
  });

export async function pruneExpiredRestorePreviews(): Promise<number> {
  const budget = createExomemWaitBudget({
    lockTimeoutMs: 200,
    statementTimeoutMs: 500,
    signal: AbortSignal.timeout(1_000),
  });
  const { rows } = await budget.run(
    () => executeExomemSql`SELECT exomem_prune_restore_previews() AS pruned`
  );
  return z.int().nonnegative().parse(rows[0]?.pruned);
}

async function preparePreview(input: z.infer<typeof cloudRestorePreview>, operatorDigest: Buffer) {
  return withExomemTransaction(async (tx) => {
    await tx`
      UPDATE exomem_cloud_restore_requests SET retired_at = statement_timestamp()
      WHERE cell_id = ${input.cell_id} AND retired_at IS NULL
        AND (confirmed_at IS NULL OR preview_expires_at <= statement_timestamp())
    `;
    const result = await tx`
      INSERT INTO exomem_cloud_restore_requests (
        cell_id, tenant_id, cell_generation, source, destination, operator_digest, preview_expires_at
      )
      SELECT cell.cell_id, cell.tenant_id, cell.generation,
             ${JSON.stringify(input.source)}::jsonb, ${JSON.stringify(input.destination)}::jsonb,
             ${operatorDigest}, clock_timestamp() + ${PREVIEW_SECONDS} * interval '1 second'
      FROM exomem_cloud_cells AS cell
      JOIN exomem_tenants AS tenant ON tenant.id = cell.tenant_id
      WHERE cell.cell_id = ${input.cell_id} AND cell.desired_state <> 'deleted'
        AND tenant.status NOT IN ('deletion_pending', 'deleted') AND tenant.desired_state <> 'deleted'
      ON CONFLICT (cell_id) WHERE retired_at IS NULL DO NOTHING
      RETURNING id, cell_id, tenant_id, source, destination, preview_expires_at, confirmed_at,
                'awaiting_verification' AS execution
    `;
    if (result.rows.length) return result;
    const pending = await tx`
      SELECT 1 FROM exomem_cloud_restore_requests WHERE cell_id = ${input.cell_id} AND retired_at IS NULL
    `;
    if (pending.rows.length) {
      throw new ExomemHostedError({
        code: "RESTORE_REQUEST_PENDING",
        status: 409,
        message: "A restore request is already active for this cell.",
      });
    }
    throw unavailable();
  });
}

async function cancelRequest(id: string, operatorDigest: Buffer) {
  try {
    return await executeExomemSql`
      UPDATE exomem_cloud_restore_requests
      SET cancelled_at = COALESCE(cancelled_at, clock_timestamp())
      WHERE id = ${id}::uuid AND operator_digest = ${operatorDigest}
        AND (retired_at IS NULL OR cancelled_at IS NOT NULL)
      RETURNING id, cell_id, tenant_id, source, destination, preview_expires_at, confirmed_at,
                'cancelled' AS execution
    `;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P0101") {
      throw new ExomemHostedError({
        code: "RESTORE_PERMISSION_ISSUED",
        status: 409,
        message: "The platform has issued permission to write for this restore.",
      });
    }
    throw error;
  }
}

/** Record an operator's intent. The storage verifier must separately qualify execution. */
export async function recordCloudRestoreRequest(body: unknown, operatorDigest: Buffer) {
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) throw exomemErrors.invalidRequest();
  const input = parsed.data;
  const budget = createExomemWaitBudget({
    lockTimeoutMs: 500,
    statementTimeoutMs: 1_000,
    signal: AbortSignal.timeout(2_000),
  });
  const { rows } = await budget.run(() => {
    if (input.action === "preview") return preparePreview(input, operatorDigest);
    if (input.action === "cancel") return cancelRequest(input.id, operatorDigest);
    return executeExomemSql`
      UPDATE exomem_cloud_restore_requests AS restore
      SET confirmed_at = COALESCE(restore.confirmed_at, statement_timestamp())
      FROM exomem_cloud_cells AS cell, exomem_tenants AS tenant
      WHERE restore.id = ${input.id}::uuid AND restore.operator_digest = ${operatorDigest}
        AND restore.cancelled_at IS NULL
        AND (restore.confirmed_at IS NOT NULL OR (
          restore.retired_at IS NULL AND restore.preview_expires_at > statement_timestamp()
        ))
        AND cell.cell_id = restore.cell_id AND cell.tenant_id = restore.tenant_id
        AND cell.generation = restore.cell_generation AND cell.desired_state <> 'deleted'
        AND tenant.id = restore.tenant_id AND tenant.status NOT IN ('deletion_pending', 'deleted')
        AND tenant.desired_state <> 'deleted'
      RETURNING restore.id, restore.cell_id, restore.tenant_id, restore.source,
                restore.destination, restore.preview_expires_at, restore.confirmed_at,
                CASE WHEN restore.retired_at IS NOT NULL OR restore.preview_expires_at <= statement_timestamp()
                     THEN 'expired' ELSE 'awaiting_verification' END AS execution
    `;
  });
  const intent = rows[0];
  if (!intent) throw unavailable();
  return { ...intent, provenance: "operator_attested" };
}
