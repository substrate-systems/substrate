import { z } from "zod";
import { cloudRestorePreview } from "../exomem/cloud-restore-contract";
import { createExomemWaitBudget, executeExomemSql } from "./db";
import { exomemErrors, ExomemHostedError } from "./errors";

const PREVIEW_SECONDS = 300;
const requestSchema = z.discriminatedUnion("action", [
  cloudRestorePreview,
  z.strictObject({ action: z.literal("confirm"), id: z.uuid() }),
]);

const unavailable = () =>
  new ExomemHostedError({
    code: "RESTORE_REQUEST_UNAVAILABLE",
    status: 409,
    message: "Read the backup and destination again, then create a new restore preview.",
  });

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
  const { rows } = await budget.run(() =>
    input.action === "preview"
      ? executeExomemSql`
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
      RETURNING id, cell_id, tenant_id, source, destination, preview_expires_at, confirmed_at
    `
      : executeExomemSql`
      UPDATE exomem_cloud_restore_requests AS restore
      SET confirmed_at = COALESCE(restore.confirmed_at, statement_timestamp())
      FROM exomem_cloud_cells AS cell, exomem_tenants AS tenant
      WHERE restore.id = ${input.id}::uuid AND restore.operator_digest = ${operatorDigest}
        AND (restore.confirmed_at IS NOT NULL OR restore.preview_expires_at > statement_timestamp())
        AND cell.cell_id = restore.cell_id AND cell.tenant_id = restore.tenant_id
        AND cell.generation = restore.cell_generation AND cell.desired_state <> 'deleted'
        AND tenant.id = restore.tenant_id AND tenant.status NOT IN ('deletion_pending', 'deleted')
        AND tenant.desired_state <> 'deleted'
      RETURNING restore.id, restore.cell_id, restore.tenant_id, restore.source,
                restore.destination, restore.preview_expires_at, restore.confirmed_at
    `
  );
  const intent = rows[0];
  if (!intent) throw unavailable();
  return { ...intent, provenance: "operator_attested", execution: "awaiting_verification" };
}
