import { randomUUID } from "node:crypto";
import { validate as validUuid } from "uuid";
import {
  cloudImportAvailable,
  cloudImportFinished,
  type cloudImportRecipientBinding,
  IMPORT_STORAGE_CHANGED,
  MAX_IMPORT_PARTS,
  type CloudImport,
  type UploadPart,
} from "../exomem/cloud-import-contract";
import { markApplicationIssuance } from "./cloud-issuance";
import { signCloudOperationGrant } from "./cloud-operation-grants";
import { resolveCloudOwnerPrincipal } from "./cloud-owner-principal";
import {
  createExomemWaitBudget,
  executeExomemSql,
  withExomemTransaction,
  type ExomemSql,
} from "./db";
import { EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "./rate-limit";
import { ExomemHostedError, exomemErrors } from "./errors";

export type CloudImportAction =
  | "create"
  | "status"
  | "prepare-upload"
  | "complete"
  | "cancel"
  | "discard";
type CloudImportPrincipal = {
  userId: string;
  tenantId: string;
  cellId: string;
  cellDesiredState: string;
};
type PartETag = { part_number: number; etag: string };
type ImportRow = {
  import_id: string;
  cell_id: string;
  kind: string;
  declared_bytes: string;
  declared_files: string;
  requested_state: string;
  part_etags: PartETag[] | null;
  ciphertext_sha256: string | null;
  ciphertext_bytes: string | null;
  recipient: string | null;
  verified_recipient: string | null;
  import_storage_binding_id: string | null;
  upload_id: string | null;
  part_urls: UploadPart[] | null;
  urls_expire_at: Date | null;
  observed_state: string | null;
  error_code: string | null;
  created_at: Date;
  updated_at: Date;
};
type RecipientBinding = ReturnType<typeof cloudImportRecipientBinding.parse>;
type LookupRecipient = (importId: string, signal: AbortSignal) => Promise<RecipientBinding | null>;
const RECIPIENT_LOOKUP_MS = 4_000;

function importError(code: string, status: number, message: string): ExomemHostedError {
  return new ExomemHostedError({ code, status, message });
}
const notFound = () => importError("IMPORT_NOT_FOUND", 404, "the import is unavailable");
const conflict = () =>
  importError("IMPORT_CONFLICT", 409, "the import request conflicts with its current state");

/** An import belongs to the owner's one live cell, which a session must look up. */
export async function resolveCloudImportPrincipal(request: Request): Promise<CloudImportPrincipal> {
  const owner = await resolveCloudOwnerPrincipal(request);
  if (owner.via === "bearer") return owner;
  const { rows } = await executeExomemSql`
    SELECT cell_id, desired_state FROM exomem_cloud_cells
    WHERE cell_id = exomem_cloud_active_cell_id(${owner.tenantId}::uuid)
  `;
  if (!rows[0]) throw notFound();
  return {
    userId: owner.userId,
    tenantId: owner.tenantId,
    cellId: String(rows[0].cell_id),
    cellDesiredState: String(rows[0].desired_state),
  };
}

function objectBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw exomemErrors.invalidRequest();
  return value as Record<string, unknown>;
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw exomemErrors.invalidRequest();
  }
  return value;
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !validUuid(value)) throw exomemErrors.invalidRequest();
  return value.toLowerCase();
}

function report(body: Record<string, unknown>) {
  // SHA-256 uses exactly 64 hexadecimal characters; this checks format only.
  if (
    typeof body.ciphertext_sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(body.ciphertext_sha256)
  ) {
    throw exomemErrors.invalidRequest();
  }
  const ciphertextBytes = count(body.ciphertext_bytes);
  // No upload is empty, and the cell's operation grant needs a positive size, so zero fails the
  // same way with or without a grant key.
  if (ciphertextBytes === 0) throw exomemErrors.invalidRequest();
  return {
    ciphertext_sha256: body.ciphertext_sha256.toLowerCase(),
    ciphertext_bytes: ciphertextBytes,
  };
}

function partETags(value: unknown): PartETag[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_IMPORT_PARTS)
    throw exomemErrors.invalidRequest();
  const seen = new Set<number>();
  const parts = value.map((value) => {
    const part = objectBody(value);
    if (
      Object.keys(part).length !== 2 ||
      !Number.isInteger(part.part_number) ||
      typeof part.part_number !== "number" ||
      part.part_number < 1 ||
      part.part_number > MAX_IMPORT_PARTS ||
      typeof part.etag !== "string" ||
      !part.etag ||
      part.etag.length > 1024 ||
      seen.has(part.part_number)
    ) {
      throw exomemErrors.invalidRequest();
    }
    seen.add(part.part_number);
    return { part_number: part.part_number, etag: part.etag };
  });
  return parts.sort((a, b) => a.part_number - b.part_number);
}

function storedCount(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error("import count exceeds JSON integer precision");
  return parsed;
}

function status(row: ImportRow, activeBinding = row.import_storage_binding_id): CloudImport {
  const protectedImport = row.import_storage_binding_id !== null;
  const staleBinding = protectedImport && row.import_storage_binding_id !== activeBinding;
  const retired =
    row.requested_state === "cancelled" || row.requested_state === "discard_requested";
  const withholdTransport = protectedImport && (staleBinding || retired);
  const recipient = withholdTransport
    ? null
    : protectedImport
      ? row.verified_recipient
      : row.recipient;
  const observed = row.observed_state ?? "pending";
  const unfinished = !cloudImportFinished({
    observed_state: observed,
    requested_state: row.requested_state,
  });
  const waiting = protectedImport && !recipient && observed === "key_ready";
  return {
    import_id: row.import_id,
    kind: row.kind,
    declared_bytes: storedCount(row.declared_bytes),
    declared_files: storedCount(row.declared_files),
    requested_state: row.requested_state,
    observed_state: waiting ? "pending" : observed,
    recipient,
    part_urls: withholdTransport ? null : row.part_urls,
    urls_expire_at: withholdTransport ? null : (row.urls_expire_at?.toISOString() ?? null),
    error_code: staleBinding && unfinished && !retired ? IMPORT_STORAGE_CHANGED : row.error_code,
    ciphertext_sha256: row.ciphertext_sha256,
    ciphertext_bytes: row.ciphertext_bytes === null ? null : storedCount(row.ciphertext_bytes),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

export async function readCloudImport(
  principal: CloudImportPrincipal,
  importId?: string,
  lookupRecipient?: LookupRecipient
) {
  const id = importId === undefined ? null : uuid(importId);
  // Migration 0061 indexes the open predicate. Only consult history when there is no open request.
  const { rows } = await executeExomemSql`
    SELECT request.*, cell.import_storage_binding_id AS active_import_binding,
      (cell.ready AND cell.desired_state = 'running') AS serving
    FROM exomem_cloud_imports AS request
    JOIN exomem_cloud_cells AS cell ON cell.cell_id = request.cell_id
    JOIN exomem_tenants AS tenant ON tenant.id = cell.tenant_id
    WHERE cell.cell_id = ${principal.cellId} AND cell.tenant_id = ${principal.tenantId}::uuid
      AND tenant.owner_user_id = ${principal.userId}::uuid
      AND tenant.status NOT IN ('deletion_pending', 'deleted') AND cell.desired_state <> 'deleted'
      AND request.import_id = COALESCE(
        ${id}::uuid,
        (SELECT unfinished.import_id FROM exomem_cloud_imports AS unfinished WHERE unfinished.cell_id = cell.cell_id AND (
          unfinished.observed_state IS NULL
          OR unfinished.observed_state IN ('key_ready', 'importing', 'cleanup_running', 'cleanup_stopping', 'cleanup_discard_stopping', 'cleanup_pending')
          OR (unfinished.requested_state = 'discard_requested' AND unfinished.observed_state IS DISTINCT FROM 'discarded')
        )),
        (SELECT latest.import_id FROM exomem_cloud_imports AS latest WHERE latest.cell_id = cell.cell_id
          ORDER BY latest.created_at DESC, latest.import_id DESC LIMIT 1)
      )
  `;
  if (!rows[0] && id) throw notFound();
  const row = rows[0] as
    | (ImportRow & { active_import_binding: string | null; serving: boolean })
    | undefined;
  if (!row) return null;
  if (
    lookupRecipient &&
    row.serving &&
    row.requested_state === "requested" &&
    row.observed_state === "key_ready" &&
    !row.verified_recipient &&
    row.import_storage_binding_id &&
    row.import_storage_binding_id === row.active_import_binding
  ) {
    const updated = await publishVerifiedRecipient(principal, row, lookupRecipient);
    if (updated) return status(updated, row.active_import_binding);
  }
  return status(row, row.active_import_binding);
}

async function publishVerifiedRecipient(
  principal: CloudImportPrincipal,
  row: ImportRow,
  lookup: LookupRecipient
): Promise<ImportRow | null> {
  const deadline = performance.now() + RECIPIENT_LOOKUP_MS;
  const signal = AbortSignal.timeout(RECIPIENT_LOOKUP_MS);
  const budget = createExomemWaitBudget({
    lockTimeoutMs: 200,
    statementTimeoutMs: 500,
    signal,
    deadline,
  });
  try {
    const { rows } = await budget.run(() =>
      withExomemTransaction(
        (tx) => tx`
      UPDATE exomem_cloud_imports
      SET recipient_lookup_until = date_trunc('milliseconds', clock_timestamp())
        + ${Math.max(0, Math.floor(deadline - performance.now()))} * interval '1 millisecond'
      WHERE import_id = ${row.import_id}::uuid AND cell_id = ${principal.cellId}
        AND import_storage_binding_id = ${row.import_storage_binding_id}::uuid
        AND requested_state = 'requested' AND observed_state = 'key_ready' AND verified_recipient IS NULL
        AND (recipient_lookup_until IS NULL OR recipient_lookup_until <= statement_timestamp())
      RETURNING recipient_lookup_until
    `
      )
    );
    const until = rows[0]?.recipient_lookup_until as Date | undefined;
    if (!until) return null;
    if (
      !(await budget.run(() =>
        takeExomemRateLimit(EXOMEM_RATE_LIMITS.ownerImportRecipient, principal.tenantId)
      ))
    ) {
      return null;
    }
    const receipt = await budget.run(() => lookup(row.import_id, signal));
    if (
      !receipt ||
      receipt.import_id !== row.import_id ||
      receipt.storage_binding_id !== row.import_storage_binding_id
    ) {
      return null;
    }
    const published = await budget.run(
      () => executeExomemSql`
      UPDATE exomem_cloud_imports AS request
      SET verified_recipient = ${receipt.recipient},
          verified_recipient_registration_id = ${receipt.registration_id}::uuid,
          recipient_lookup_until = NULL
      FROM exomem_cloud_cells AS cell, exomem_tenants AS tenant
      WHERE request.import_id = ${row.import_id}::uuid AND request.cell_id = ${principal.cellId}
        AND request.import_storage_binding_id = ${receipt.storage_binding_id}::uuid
        AND request.requested_state = 'requested' AND request.observed_state = 'key_ready'
        AND request.verified_recipient IS NULL AND request.recipient_lookup_until = ${until}::timestamptz
        AND request.recipient_lookup_until > clock_timestamp()
        AND cell.cell_id = request.cell_id AND cell.import_storage_binding_id = request.import_storage_binding_id
        AND cell.desired_state = 'running' AND tenant.id = cell.tenant_id
        AND tenant.id = ${principal.tenantId}::uuid AND tenant.owner_user_id = ${principal.userId}::uuid
        AND tenant.status NOT IN ('deletion_pending', 'deleted')
      RETURNING request.*
    `
    );
    return (published.rows[0] as ImportRow | undefined) ?? null;
  } catch (error) {
    if (
      signal.aborted ||
      budget.timedOut ||
      (error && typeof error === "object" && "code" in error && error.code === "23514")
    ) {
      return null;
    }
    throw error;
  }
}

async function lockCell(tx: ExomemSql, principal: CloudImportPrincipal, writable: boolean) {
  const { rows } = await tx`
    SELECT cell.desired_state, cell.legacy_imports_fenced_at, cell.import_storage_binding_id
    FROM exomem_cloud_cells AS cell
    JOIN exomem_tenants AS tenant ON tenant.id = cell.tenant_id
    WHERE cell.cell_id = ${principal.cellId} AND cell.tenant_id = ${principal.tenantId}::uuid
      AND tenant.owner_user_id = ${principal.userId}::uuid
      AND tenant.status NOT IN ('deletion_pending', 'deleted') AND cell.desired_state <> 'deleted'
    FOR UPDATE OF cell
  `;
  if (!rows[0]) throw notFound();
  if (writable && !cloudImportAvailable(rows[0].desired_state))
    throw exomemErrors.entitlementDenied();
  return rows[0] as {
    desired_state: string;
    legacy_imports_fenced_at: Date | null;
    import_storage_binding_id: string | null;
  };
}

export async function mutateCloudImport(
  principal: CloudImportPrincipal,
  action: Exclude<CloudImportAction, "status">,
  value: unknown,
  importId?: string
) {
  // These keys and kinds are the closed C5 HTTP protocol, not inferred tenant vocabulary.
  const body = action === "cancel" || action === "discard" ? {} : objectBody(value);
  const keys =
    action === "create"
      ? ["import_id", "kind", "declared_bytes", "declared_files"]
      : action === "complete"
        ? ["part_etags", "ciphertext_sha256", "ciphertext_bytes"]
        : ["ciphertext_sha256", "ciphertext_bytes"];
  if (Object.keys(body).some((key) => !keys.includes(key))) throw exomemErrors.invalidRequest();
  const id =
    action === "create"
      ? body.import_id === undefined
        ? randomUUID()
        : uuid(body.import_id)
      : uuid(importId);
  const creation =
    action === "create"
      ? {
          kind: body.kind,
          declared_bytes: count(body.declared_bytes),
          declared_files: count(body.declared_files),
        }
      : null;
  if (creation && creation.kind !== "adopt" && creation.kind !== "archive_members")
    throw exomemErrors.invalidRequest();
  const prepared = action === "prepare-upload" || action === "complete" ? report(body) : null;
  const parts = action === "complete" ? partETags(body.part_etags) : null;
  try {
    return await withExomemTransaction(async (tx) => {
      const cell = await lockCell(tx, principal, action === "create" || prepared !== null);
      const binding = cell.import_storage_binding_id;
      const existing = await tx`
        SELECT * FROM exomem_cloud_imports
        WHERE import_id = ${id}::uuid AND cell_id = ${principal.cellId} FOR UPDATE
      `;
      const row = existing.rows[0] as ImportRow | undefined;
      if (creation) {
        if (row) {
          if (
            row.kind !== creation.kind ||
            storedCount(row.declared_bytes) !== creation.declared_bytes ||
            storedCount(row.declared_files) !== creation.declared_files
          )
            throw conflict();
          return { import: status(row, binding), created: false };
        }
        if (cell.legacy_imports_fenced_at && !binding) throw conflict();
        const inserted = await tx`
          INSERT INTO exomem_cloud_imports (import_id, cell_id, kind, declared_bytes, declared_files, import_storage_binding_id)
          VALUES (${id}::uuid, ${principal.cellId}, ${creation.kind}, ${creation.declared_bytes}, ${creation.declared_files}, ${binding}::uuid)
          RETURNING *
        `;
        return { import: status(inserted.rows[0] as ImportRow), created: true };
      }
      if (!row) throw notFound();
      if (prepared) {
        const protectedImport = row.import_storage_binding_id !== null;
        if (protectedImport && row.import_storage_binding_id !== binding) {
          throw importError(
            IMPORT_STORAGE_CHANGED,
            409,
            "The storage for this import changed. Cancel this import and start a new one."
          );
        }
        if (!protectedImport && cell.legacy_imports_fenced_at) throw conflict();
        const recipient = protectedImport ? row.verified_recipient : row.recipient;
        if (
          row.ciphertext_sha256 !== null &&
          (row.ciphertext_sha256 !== prepared.ciphertext_sha256 ||
            storedCount(row.ciphertext_bytes!) !== prepared.ciphertext_bytes)
        )
          throw conflict();
        if (action === "prepare-upload" && row.ciphertext_sha256 !== null) {
          return { import: status(row, binding), created: false };
        }
        if (parts && row.part_etags !== null) {
          if (
            row.part_etags.length !== parts.length ||
            row.part_etags.some(
              (part, index) =>
                part.part_number !== parts[index].part_number || part.etag !== parts[index].etag
            )
          )
            throw conflict();
          return { import: status(row, binding), created: false };
        }
        if (row.requested_state !== "requested" || row.observed_state !== "key_ready" || !recipient)
          throw conflict();
        if (parts) {
          const issuedParts = row.part_urls?.map((part) => part.part_number).sort((a, b) => a - b);
          if (
            row.ciphertext_sha256 === null ||
            !row.upload_id ||
            !issuedParts ||
            !row.urls_expire_at ||
            new Date(row.urls_expire_at).getTime() <= Date.now() ||
            issuedParts.length !== parts.length ||
            issuedParts.some((partNumber, index) => parts[index].part_number !== partNumber)
          ) {
            throw conflict();
          }
        }
        // The upload is complete once the part ETags arrive, and the declared size and digest are
        // frozen by then. The grant binds both; a prepare-upload has no grant to sign yet. Null when
        // no grant key is configured; the cells then log `grant_missing`.
        const operationGrant = parts
          ? await signCloudOperationGrant({
              operation: "import",
              tenantId: principal.tenantId,
              cellId: principal.cellId,
              operationId: id,
              ciphertextBytes: prepared.ciphertext_bytes,
              ciphertextSha256: prepared.ciphertext_sha256,
              ...(protectedImport ? { recipient } : {}),
            })
          : null;
        if (protectedImport && parts && !operationGrant) throw conflict();
        if (operationGrant) await markApplicationIssuance(tx);
        const updated = await tx`
          UPDATE exomem_cloud_imports
          SET ciphertext_sha256 = ${prepared.ciphertext_sha256}, ciphertext_bytes = ${prepared.ciphertext_bytes},
              part_etags = ${parts === null ? null : JSON.stringify(parts)}::jsonb,
              requested_state = ${parts ? "uploaded" : "requested"},
              operation_grant = ${operationGrant}
          WHERE import_id = ${id}::uuid AND cell_id = ${principal.cellId} RETURNING *
        `;
        return { import: status(updated.rows[0] as ImportRow, binding), created: false };
      }
      const requested = action === "cancel" ? "cancelled" : "discard_requested";
      if (row.requested_state === requested)
        return { import: status(row, binding), created: false };
      // C5 fixes terminal observations; cancellation must never invent one.
      if (
        action === "cancel" &&
        (row.requested_state === "discard_requested" ||
          ["done", "failed", "expired", "discarded"].includes(row.observed_state ?? ""))
      )
        throw conflict();
      const updated = await tx`
        UPDATE exomem_cloud_imports SET requested_state = ${requested}
        WHERE import_id = ${id}::uuid AND cell_id = ${principal.cellId} RETURNING *
      `;
      return { import: status(updated.rows[0] as ImportRow, binding), created: false };
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "23505")
      throw conflict();
    throw error;
  }
}
