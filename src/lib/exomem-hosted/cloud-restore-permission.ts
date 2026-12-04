/**
 * The restore permission that the platform executor requests for one admitted worker (Exomem
 * `contain-cloud-controller-compromise`, D4 "Restore execution").
 *
 * Substrate signs it with the operation grant key and the shared signer (`cloud-jwt.ts`), and
 * only when the protected journal holds exactly the worker that the executor names: the Pod UID,
 * service account UID, restore attempt, writer ID and fence generation of an active writer, for a
 * confirmed restore that is not cancelled, retired or expired, and whose permission nobody has
 * consumed. The source and destination come from the confirmed request row, never from the
 * caller. The executor supplies only the process nonce and the mounted-storage evidence: Substrate
 * binds them and cannot check them. The executor consumes the permission against the journal
 * before it returns it, and the journal's trigger is the once-only authority: a permission that
 * loses a race with cancellation is never delivered.
 *
 * The cell's verifier (`cloud_restore_permission.py`, `RestorePermission`) accepts exactly these
 * claims and no others: `aud`, `iat`, `exp`, `jti`, `tenant_id`, `cell_id`, `operation`,
 * `operation_id`, `pod_uid`, `fence_generation`, `process_nonce`, `source` and `destination`.
 * Change a claim here and in that verifier in the same release.
 *
 * Only the executor calls this, over its own channel: an HMAC of the request body under a secret
 * that the cell controller does not hold.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { CLOUD_CELL_ID_PATTERN } from "../exomem/cloud-cell-id";
import { cloudRestorePreview } from "../exomem/cloud-restore-contract";
import { readBoundedBytes } from "./bounded-json";
import {
  loadCloudGrantSigningKey,
  loadCloudRestoreExecutorSecret,
  type EnvironmentSource,
} from "./cloud-config";
import { signCloudJwt } from "./cloud-jwt";
import { createExomemWaitBudget, executeExomemSql } from "./db";
import {
  alertEndpointNotFound,
  ExomemHostedError,
  exomemErrors,
  safeErrorResponse,
} from "./errors";
import { emitAccessEvent, newRequestId } from "./http";

const CLOUD_GRANT_AUDIENCE = "exomem-cell-operation";
/** The cell's `RESTORE_JOB_SECONDS`: it refuses a permission that lives longer. */
const PERMISSION_LIFETIME_SECONDS = 900;
const MAX_BODY_BYTES = 4096;
export const RESTORE_EXECUTOR_SIGNATURE_HEADER = "x-exomem-executor-signature";

const CANONICAL_UUID = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
// The wire carries kernel IDs as canonical decimal strings, because they can pass JavaScript's safe integers.
const KERNEL_ID = z
  .string()
  .regex(/^[1-9][0-9]{0,19}$/)
  .refine((value) => BigInt(value) <= BigInt("18446744073709551615"));

const requestSchema = z.strictObject({
  cell_id: z.string().regex(CLOUD_CELL_ID_PATTERN),
  operation_id: CANONICAL_UUID,
  writer_id: CANONICAL_UUID,
  fence_generation: z.int().positive(),
  pod_uid: CANONICAL_UUID,
  account_uid: CANONICAL_UUID,
  process_nonce: CANONICAL_UUID,
  storage_binding_id: CANONICAL_UUID,
  physical_device_id: z.string().min(1).max(512),
  fingerprint: z.strictObject({
    mount_id: KERNEL_ID,
    device_major: z.int().nonnegative(),
    device_minor: z.int().nonnegative(),
    inode: KERNEL_ID,
    read_only: z.boolean(),
  }),
});

export type CloudRestorePermissionRequest = z.infer<typeof requestSchema>;

const basisSchema = z.object({
  tenant_id: CANONICAL_UUID,
  source: cloudRestorePreview.shape.source,
  destination: cloudRestorePreview.shape.destination,
  permit_until_epoch: z.number().positive(),
});

const refused = () =>
  new ExomemHostedError({
    code: "RESTORE_PERMISSION_REFUSED",
    status: 409,
    message:
      "The journal does not hold this exact worker for a confirmed restore that has not expired, been cancelled or been consumed.",
  });

const unavailable = () =>
  new ExomemHostedError({
    code: "RESTORE_PERMISSION_UNAVAILABLE",
    status: 503,
    message: "Substrate cannot sign a restore permission now.",
    retryable: true,
  });

/**
 * The signed permission for one worker process, or a thrown refusal. Signing has no side effect,
 * so the executor may repeat a request that timed out with the same worker and process nonce.
 */
export async function signCloudRestorePermission(
  request: CloudRestorePermissionRequest,
  options: { env?: EnvironmentSource; now?: number } = {}
): Promise<string> {
  const key = loadCloudGrantSigningKey(options.env);
  if (!key) throw unavailable();

  const budget = createExomemWaitBudget({
    lockTimeoutMs: 200,
    statementTimeoutMs: 500,
    signal: AbortSignal.timeout(1_000),
  });
  const { rows } = await budget.run(
    () => executeExomemSql`
      SELECT tenant_id, source, destination, permit_until_epoch
      FROM exomem_read_restore_permission_basis(
        ${request.writer_id}::uuid, ${request.fence_generation}::bigint, ${request.cell_id}::text,
        ${request.operation_id}::uuid, ${request.pod_uid}::uuid, ${request.account_uid}::uuid,
        ${request.storage_binding_id}::uuid
      )
    `
  );
  if (!rows[0]) throw refused();
  const basis = basisSchema.parse(rows[0]);
  // Until an independently assigned store exists for a legacy repository, those restores stay in report mode.
  if (basis.source.generation === "legacy") throw refused();

  const now = options.now ?? Math.floor(Date.now() / 1000);
  // The permission never outlives the journal's permit; the trigger enforces the same bound at consumption.
  const lifetimeSeconds = Math.min(
    PERMISSION_LIFETIME_SECONDS,
    Math.floor(basis.permit_until_epoch - now)
  );
  if (lifetimeSeconds < 1) throw refused();

  const { source, destination } = basis;
  return signCloudJwt(
    {
      tenant_id: basis.tenant_id,
      cell_id: request.cell_id,
      operation: "restore",
      operation_id: request.operation_id,
      pod_uid: request.pod_uid,
      fence_generation: request.fence_generation,
      process_nonce: request.process_nonce,
      source: {
        kind: "restic",
        snapshot_id: source.snapshot_id,
        repository: `s3:${source.endpoint}/${source.bucket}/cells/${request.cell_id}/repo-${source.generation}`,
        repository_generation: source.generation,
      },
      destination: {
        storage_binding_id: request.storage_binding_id,
        // z.uuid accepts uppercase; the cell requires the canonical lowercase form.
        namespace_uid: destination.namespace_uid.toLowerCase(),
        claim_uid: destination.claim_uid.toLowerCase(),
        volume_uid: destination.volume_uid.toLowerCase(),
        csi_handle: destination.csi_volume_handle,
        physical_device_id: request.physical_device_id,
        fingerprint: request.fingerprint,
      },
    },
    { key, audience: CLOUD_GRANT_AUDIENCE, lifetimeSeconds, now }
  );
}

function executorSignatureMatches(
  body: Uint8Array,
  header: string | null,
  secret: string
): boolean {
  const expected = `v1=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const given = header ?? "";
  return (
    Buffer.byteLength(given) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(given), Buffer.from(expected))
  );
}

/** The route's whole behaviour: authenticate the executor, then sign. Every refusal is value-free. */
export async function handleCloudRestorePermissionRequest(
  request: Request,
  options: { env?: EnvironmentSource; now?: number } = {}
): Promise<Response> {
  const requestId = newRequestId();
  try {
    const secret = loadCloudRestoreExecutorSecret(options.env);
    // An unconfigured route and a wrong signature answer alike, so the route reveals nothing to a prober.
    if (!secret) throw alertEndpointNotFound();
    const body = await readBoundedBytes(request, MAX_BODY_BYTES);
    if (
      !executorSignatureMatches(
        body,
        request.headers.get(RESTORE_EXECUTOR_SIGNATURE_HEADER),
        secret
      )
    ) {
      throw alertEndpointNotFound();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      throw exomemErrors.invalidRequest();
    }
    const checked = requestSchema.safeParse(parsed);
    if (!checked.success) throw exomemErrors.invalidRequest();
    const grant = await signCloudRestorePermission(checked.data, options);
    emitAccessEvent({ event: "exomem.restore-permission.signed", outcome: "succeeded", requestId });
    return Response.json({ grant }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const safe = error instanceof ExomemHostedError ? error : null;
    emitAccessEvent({
      event: "exomem.restore-permission.refused",
      outcome: "denied",
      requestId,
      errorCode: safe?.code ?? "INTERNAL_ERROR",
    });
    return safeErrorResponse(error, requestId);
  }
}
