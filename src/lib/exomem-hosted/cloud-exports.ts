/**
 * Owner exports (`launch-exomem-cloud-web`, task 5.6; shared contract C6).
 *
 * Substrate writes only the request columns of `exomem_cloud_exports`:
 * `export_id`, `cell_id`, `requested_state`, `link_requested_at` and the signed
 * `operation_grant` and `recipient` that it stores once, at creation. The cell
 * controller packs legacy ZIPs and presigns their links. An encrypted export
 * is published by the protected executor in `exomem_cloud_export_attempts`,
 * which this module only reads: its link is the one the executor presigned at
 * publication.
 * Every read and write here joins the export to the caller's own tenant, so
 * an export id from another tenant is simply not found. The caller is the
 * owner's browser session or the owner's Cloud OAuth bearer
 * (`resolveCloudOwnerPrincipal`).
 *
 * A download link is returned to the authenticated owner's HTTP response and
 * nowhere else: this module never logs it, sends it or stores it outside the
 * export row or the executor's attempt row.
 */

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { validate as validUuid } from "uuid";
import { z } from "zod";
import {
  CLOUD_ENCRYPTED_EXPORT_FORMAT,
  cloudProtectedExportLink,
  type CloudProtectedExportLink,
} from "../exomem/cloud-export-contract";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import {
  loadCloudExportStagingHost,
  loadExomemCloudResource,
  type EnvironmentSource,
} from "./cloud-config";
import { ERROR_CODE_FORMAT } from "./error-code-format";
import { cloudBearerChallenge } from "./cloud-oauth";
import { cloudX25519Recipient } from "../exomem/cloud-age-recipient";
import { markApplicationIssuance } from "./cloud-issuance";
import { signCloudOperationGrant } from "./cloud-operation-grants";
import { resolveCloudOwnerPrincipal, type CloudOwnerPrincipal } from "./cloud-owner-principal";
import { ExomemHostedError, exomemErrors, safeErrorResponse } from "./errors";
import { readBoundedJsonRequest } from "./http";
import { EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "./rate-limit";
import type { FactorActor } from "./sign-in-factor-state";
import { queueTenantLockNotice } from "./tenant-lock-notices";
import { CEREMONY_PROOF_BODY } from "./tenant-lock-route-input";
import { tenantLockEnabled } from "./tenant-lock-switch";
import { authorizeLockedCellOperation, lockedLiveCell } from "./tenant-lock-waits";

/** Exports one tenant may start in a rolling 24 hours; each one pauses a serving cell. */
const CLOUD_EXPORTS_PER_DAY = 3;
const LINK_WAIT_MS = 8_000;
const LINK_POLL_MS = 250;
// The controller promises 5-minute links. A link whose recorded expiry is
// further away than that plus clock skew is refused. This bounds the expiry the
// controller records, not the signed URL's own lifetime, which only the
// controller sets.
const LINK_LIFETIME_MS = 5 * 60 * 1000;
const LINK_CLOCK_SKEW_MS = 60 * 1000;

export type CloudExportRow = {
  export_id: string;
  recipient: string | null;
  requested_state: "requested" | "superseded";
  observed_state: "packing" | "ready" | "failed" | "expired" | null;
  error_code: string | null;
  archive_bytes: string | null;
  archive_sha256: string | null;
  ready_at: Date | null;
  expires_at: Date | null;
  created_at: Date;
  // The executor's attempt for a protected export; every field is null for a legacy export and
  // for a protected one that has no attempt yet. `verified_at` is publication.
  verified_at: Date | null;
  link_expires_at: Date | null;
  ended_at: Date | null;
  sealed_bytes: string | null;
  sealed_sha256: string | null;
};

type CellDesiredState = "running" | "read_only" | "stopped" | "deleted";

export type CloudExportDisplay =
  | { state: "none" }
  | { state: "packing"; export_id: string; requested_at: string }
  | {
      state: "ready";
      export_id: string;
      requested_at: string;
      ready_at: string;
      expires_at: string;
      archive_bytes: number | null;
      // Migration 0066 requires it on a ready row; the CLI verifies the download against it.
      archive_sha256: string;
    }
  // `expires_at` is when the export expired; null when a newer export replaced it.
  | { state: "expired"; export_id: string; requested_at: string; expires_at: string | null }
  | { state: "failed"; export_id: string; requested_at: string; error_code: string };

/**
 * The export row on Home. `pauses_assistants` says whether an export stops a
 * cell that serves assistants. It keys on the desired state, because the
 * export hold itself moves the observed state to `stopping` and `stopped`.
 */
export type CloudExportSummary = CloudExportDisplay & {
  pauses_assistants: boolean;
  format?: typeof CLOUD_ENCRYPTED_EXPORT_FORMAT;
  new_export_format?: typeof CLOUD_ENCRYPTED_EXPORT_FORMAT;
  new_export_supersedes?: string;
};

export type CloudExportPrincipal = { userId: string; tenantId: string };

export type CloudExportDependencies = {
  env?: EnvironmentSource;
  /** How long the link request waits for the cell controller. */
  linkWaitMs?: number;
};

/** Release flag: off until the cell controller that packs exports is live. */
export function cloudExportsEnabled(env: EnvironmentSource = process.env): boolean {
  return env.EXOMEM_CLOUD_EXPORTS_ENABLED?.trim().toLowerCase() === "true";
}

const EXPORT_FAILED_CODE = "EXPORT_FAILED";
// The executor ended the attempt before it published, so no version can follow.
const EXPORT_ATTEMPT_ENDED_CODE = "EXPORT_ATTEMPT_ENDED";

/** The one display rule for an export row. */
function cloudExportDisplay(row: CloudExportRow | null, now: Date): CloudExportDisplay {
  if (!row) return { state: "none" };
  const base = { export_id: row.export_id, requested_at: row.created_at.toISOString() };
  if (row.requested_state === "superseded") return { state: "expired", ...base, expires_at: null };
  if (row.recipient) return protectedExportDisplay(row, base, now);
  if (row.observed_state === "expired") {
    return { state: "expired", ...base, expires_at: row.expires_at?.toISOString() ?? null };
  }
  if (row.observed_state === "failed") {
    // C6 requires an error code on a failed row.
    return { state: "failed", ...base, error_code: row.error_code as string };
  }
  if (row.observed_state === "ready") {
    // C6 requires ready_at and expires_at on a ready row.
    if (!row.expires_at || !row.ready_at || now >= row.expires_at) {
      return { state: "expired", ...base, expires_at: row.expires_at?.toISOString() ?? null };
    }
    const bytes = row.archive_bytes === null ? null : Number(row.archive_bytes);
    return {
      state: "ready",
      ...base,
      ready_at: row.ready_at.toISOString(),
      expires_at: row.expires_at.toISOString(),
      archive_bytes: bytes !== null && Number.isSafeInteger(bytes) ? bytes : null,
      archive_sha256: row.archive_sha256 as string,
    };
  }
  return { state: "packing", ...base };
}

/**
 * An encrypted export's display. Once the executor publishes it (`verified_at`),
 * only `requested_state` and the attempt row decide: the controller's
 * observations, which can include a late `failed` or a past `expires_at`, cannot
 * take away a version that was verified and linked. Before publication the
 * controller's own observation is all there is to show.
 */
function protectedExportDisplay(
  row: CloudExportRow,
  base: { export_id: string; requested_at: string },
  now: Date
): CloudExportDisplay {
  if (row.verified_at) {
    // The executor records the link expiry with the verification; migration 0115 requires it.
    const linkExpiresAt = row.link_expires_at as Date;
    if (row.ended_at || now >= linkExpiresAt) {
      return { state: "expired", ...base, expires_at: linkExpiresAt.toISOString() };
    }
    const bytes = Number(row.sealed_bytes);
    return {
      state: "ready",
      ...base,
      ready_at: row.verified_at.toISOString(),
      expires_at: linkExpiresAt.toISOString(),
      archive_bytes: Number.isSafeInteger(bytes) ? bytes : null,
      archive_sha256: row.sealed_sha256 as string,
    };
  }
  // An ended attempt that never published cannot publish later, whatever the controller still observes.
  if (row.ended_at) {
    return { state: "failed", ...base, error_code: EXPORT_ATTEMPT_ENDED_CODE };
  }
  if (row.observed_state === "expired") {
    return { state: "expired", ...base, expires_at: row.expires_at?.toISOString() ?? null };
  }
  if (row.observed_state === "failed") {
    // A controller code reaches the owner only in this shape, so a value that is not a code never shows.
    const code = row.error_code ?? "";
    return {
      state: "failed",
      ...base,
      error_code: ERROR_CODE_FORMAT.test(code) ? code : EXPORT_FAILED_CODE,
    };
  }
  return { state: "packing", ...base };
}

/**
 * The open protected request, which stays open until a new export names it as
 * `supersedes_export_id`.
 */
function exportToSupersede(
  row: Pick<CloudExportRow, "export_id" | "recipient" | "requested_state"> | null
): string | null {
  return row?.recipient && row.requested_state === "requested" ? row.export_id : null;
}

function cloudExportSummary(
  row: CloudExportRow | null,
  cell: Pick<LiveCell, "desired_state" | "encrypted_exports_enrolled_at"> | null,
  now: Date
): CloudExportSummary {
  const display = cloudExportDisplay(row, now);
  const hideLegacyStatus =
    cell?.encrypted_exports_enrolled_at && !row?.recipient && display.state !== "packing";
  const supersedes = exportToSupersede(row);
  return {
    ...(hideLegacyStatus ? { state: "none" } : display),
    pauses_assistants: cell?.desired_state === "running" || cell?.desired_state === "read_only",
    ...(row?.recipient ? { format: CLOUD_ENCRYPTED_EXPORT_FORMAT } : {}),
    ...(cell?.encrypted_exports_enrolled_at
      ? { new_export_format: CLOUD_ENCRYPTED_EXPORT_FORMAT }
      : {}),
    ...(supersedes && !hideLegacyStatus ? { new_export_supersedes: supersedes } : {}),
  };
}

function exportError(code: string, status: number, message: string): ExomemHostedError {
  return new ExomemHostedError({ code, status, message });
}
const notFound = () => exportError("NOT_FOUND", 404, "the export is unavailable");
const unavailable = () => exportError("EXPORT_UNAVAILABLE", 403, "this account cannot export now");
const inProgress = () =>
  exportError("EXPORT_IN_PROGRESS", 409, "an export is already being packed");
const noData = () => exportError("EXPORT_NO_DATA", 409, "this account has never held data");
const conflict = () => exportError("EXPORT_CONFLICT", 409, "that export id is in use");
const notReady = () => exportError("EXPORT_NOT_READY", 409, "the export has no download");
const expired = () => exportError("EXPORT_EXPIRED", 410, "the export has expired");
const linkInvalid = () =>
  exportError("EXPORT_LINK_INVALID", 502, "the export link could not be issued");
const encryptionUnavailable = () =>
  exportError(
    "EXPORT_ENCRYPTION_UNAVAILABLE",
    409,
    "this cell is not enrolled for encrypted exports"
  );
const encryptionRequired = () =>
  exportError("EXPORT_ENCRYPTION_REQUIRED", 409, "request an encrypted export for this cell");
const signingUnavailable = () =>
  exportError("EXPORT_SIGNING_UNAVAILABLE", 503, "encrypted export signing is unavailable");

type LiveCell = {
  cell_id: string;
  desired_state: CellDesiredState;
  observed_image: string | null;
  encrypted_exports_enrolled_at: Date | null;
};

async function lockLiveCell(
  tx: ExomemSql,
  principal: CloudExportPrincipal
): Promise<LiveCell | null> {
  const { rows } = await tx`
    /* exomem-cloud:export-lock-cell */
    SELECT cell.cell_id, cell.desired_state, cell.observed_image, cell.encrypted_exports_enrolled_at
    FROM exomem_cloud_cells AS cell
    JOIN exomem_tenants AS tenant ON tenant.id = cell.tenant_id
    WHERE cell.cell_id = exomem_cloud_active_cell_id(${principal.tenantId}::uuid)
      AND tenant.owner_user_id = ${principal.userId}::uuid
      AND tenant.status NOT IN ('deletion_pending', 'deleted')
    FOR UPDATE OF cell
  `;
  return (rows[0] as LiveCell | undefined) ?? null;
}

/** The newest export of the tenant's live cell, with that cell's desired state. */
export async function readCloudExport(
  principal: CloudExportPrincipal,
  now: Date = new Date()
): Promise<CloudExportSummary> {
  const { rows } = await executeExomemSql`
    /* exomem-cloud:export-read */
    SELECT cell.desired_state, cell.encrypted_exports_enrolled_at, newest.*
    FROM exomem_cloud_cells AS cell
    JOIN exomem_tenants AS tenant ON tenant.id = cell.tenant_id
    LEFT JOIN LATERAL (
      SELECT export.export_id, export.recipient, export.requested_state, export.observed_state,
             export.error_code, export.archive_bytes, export.archive_sha256, export.ready_at,
             export.expires_at, export.created_at, attempt.verified_at, attempt.link_expires_at,
             attempt.ended_at, attempt.sealed_bytes, attempt.sealed_sha256
      FROM exomem_cloud_exports AS export
      LEFT JOIN exomem_cloud_export_attempts AS attempt ON attempt.export_id = export.export_id
      WHERE export.cell_id = cell.cell_id
      ORDER BY export.created_at DESC, export.export_id DESC
      LIMIT 1
    ) AS newest ON true
    WHERE cell.cell_id = exomem_cloud_active_cell_id(${principal.tenantId}::uuid)
      AND tenant.owner_user_id = ${principal.userId}::uuid
      AND tenant.status NOT IN ('deletion_pending', 'deleted')
    LIMIT 1
  `;
  const row = rows[0] as
    | (CloudExportRow & Pick<LiveCell, "desired_state" | "encrypted_exports_enrolled_at">)
    | undefined;
  if (!row) return cloudExportSummary(null, null, now);
  return cloudExportSummary(row.export_id ? row : null, row, now);
}

/** A locked cell exports only to its owner's browser session; a bearer is told to use Home. */
function lockedExportActor(
  principal: CloudOwnerPrincipal
): Extract<FactorActor, { kind: "owner" }> {
  if (principal.via !== "session") throw exomemErrors.tenantLockHomeRequired();
  return {
    kind: "owner",
    sessionId: principal.sessionId,
    tenantId: principal.tenantId,
    userId: principal.userId,
    reviewer: principal.reviewer,
  };
}

/**
 * Starts an export, or answers a retry of the same `export_id`. A ready
 * export of the cell is superseded in the same transaction, so the cell
 * controller deletes its archive. A cell under the tenant lock exports only
 * through `authorizeLockedCellOperation`, in this transaction.
 */
async function createCloudExport(
  principal: CloudOwnerPrincipal,
  request: CreateExportRequest,
  env: EnvironmentSource | undefined,
  now: Date = new Date()
): Promise<{ export: CloudExportSummary; created: boolean }> {
  const exportId = request.export_id?.toLowerCase() ?? randomUUID();
  const recipient = "recipient" in request ? request.recipient : null;
  const predecessor =
    "supersedes_export_id" in request ? request.supersedes_export_id?.toLowerCase() : undefined;
  try {
    const outcome = await withExomemTransaction(async (tx) => {
      // The tenant row lock comes before the cell's, in the lock ceremonies' order, so a ceremony,
      // a wait and this export serialize per tenant. With the switch off it locks and reads nothing.
      const lockedCellId = await lockedLiveCell(tx, principal.tenantId);
      const cell = await lockLiveCell(tx, principal);
      if (!cell) throw unavailable();
      const lockActor = lockedCellId ? lockedExportActor(principal) : null;
      if (recipient && !cell.encrypted_exports_enrolled_at) throw encryptionUnavailable();
      // A locked cell's vault leaves only sealed to the owner's key, never as a legacy ZIP.
      if (!recipient && (cell.encrypted_exports_enrolled_at || lockActor))
        throw encryptionRequired();
      const retried = await exportRow(tx, cell.cell_id, exportId);
      if (retried) {
        if (retried.recipient !== recipient) throw conflict();
        return { export: cloudExportSummary(retried, cell, now), created: false };
      }
      if (lockActor) {
        const authorized = await authorizeLockedCellOperation(tx, lockActor, {
          cellId: cell.cell_id,
          ceremony: "exportLockedCell",
          args: { exportId, recipient, supersedesExportId: predecessor ?? null },
          wait: "export",
          proof: "proof" in request ? (request.proof ?? null) : null,
          totpCode: "totpCode" in request ? (request.totpCode ?? null) : null,
          nextTotpCode: "nextTotpCode" in request ? (request.nextTotpCode ?? null) : null,
        });
        // Returned, not thrown: the app's counted try commits with the transaction.
        if ("refusal" in authorized) return authorized;
        // A used wait queues its own notice; an unlocked export tells the owner here.
        if (authorized.via === "ceremony") {
          await queueTenantLockNotice(tx, authorized.account, {
            change: "export_started",
            dedupeKey: `export_started:${exportId}`,
          });
        }
      }
      if (!cell.observed_image) {
        // cellctl records an image only once a pod of the cell was ready, so a
        // cell without one never served and holds no vault to pack.
        throw noData();
      }
      const open = await tx`
        SELECT export_id, recipient, requested_state FROM exomem_cloud_exports
        WHERE cell_id = ${cell.cell_id} AND requested_state = 'requested'
          AND (recipient IS NOT NULL OR observed_state IS NULL OR observed_state = 'packing')
        LIMIT 1
      `;
      const current = open.rows[0] as
        | Pick<CloudExportRow, "export_id" | "recipient" | "requested_state">
        | undefined;
      const required = exportToSupersede(current ?? null);
      if (predecessor && predecessor !== required) throw conflict();
      if (current && !predecessor) throw inProgress();
      // Counted over the tenant's cells, so a re-admitted account keeps its window.
      const recent = await tx`
        SELECT count(*)::integer AS started,
               min(export.created_at) AS oldest
        FROM exomem_cloud_exports AS export
        JOIN exomem_cloud_cells AS any_cell ON any_cell.cell_id = export.cell_id
        WHERE any_cell.tenant_id = ${principal.tenantId}::uuid
          AND export.created_at > now() - interval '24 hours'
      `;
      const window = recent.rows[0] as { started: number; oldest: Date | null };
      if (window.started >= CLOUD_EXPORTS_PER_DAY) {
        const retryAfterMs = window.oldest
          ? Math.max(1_000, window.oldest.getTime() + 24 * 60 * 60 * 1000 - now.getTime())
          : undefined;
        throw new ExomemHostedError({
          code: "RATE_LIMITED",
          status: 429,
          message: "too many exports in 24 hours",
          retryable: true,
          retryAfterMs,
        });
      }
      if (predecessor) {
        await tx`
          UPDATE exomem_cloud_exports SET requested_state = 'superseded'
          WHERE cell_id = ${cell.cell_id} AND export_id = ${predecessor}::uuid
        `;
      } else if (!recipient) {
        await tx`
          UPDATE exomem_cloud_exports SET requested_state = 'superseded'
          WHERE cell_id = ${cell.cell_id} AND requested_state = 'requested' AND observed_state = 'ready'
        `;
      }
      // Null when no grant key is configured; the cells then log `grant_missing`.
      const operationGrant = await signCloudOperationGrant(
        {
          operation: "export",
          tenantId: principal.tenantId,
          cellId: cell.cell_id,
          operationId: exportId,
          ...(recipient ? { recipient } : {}),
        },
        { env }
      );
      if (recipient && !operationGrant) throw signingUnavailable();
      await markApplicationIssuance(tx);
      await tx`
        INSERT INTO exomem_cloud_exports (export_id, cell_id, operation_grant, recipient)
        VALUES (${exportId}::uuid, ${cell.cell_id}, ${operationGrant}, ${recipient})
      `;
      const row = await exportRow(tx, cell.cell_id, exportId);
      return { export: cloudExportSummary(row, cell, now), created: true };
    });
    if ("refusal" in outcome) throw outcome.refusal;
    return outcome;
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw (error as { constraint?: string }).constraint === "exomem_cloud_exports_open_cell_idx"
        ? inProgress()
        : conflict();
    }
    throw error;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "23505";
}

async function exportRow(
  tx: ExomemSql,
  cellId: string,
  exportId: string
): Promise<CloudExportRow | null> {
  const { rows } = await tx`
    SELECT export.export_id, export.recipient, export.requested_state, export.observed_state,
           export.error_code, export.archive_bytes, export.archive_sha256, export.ready_at,
           export.expires_at, export.created_at, attempt.verified_at, attempt.link_expires_at,
           attempt.ended_at, attempt.sealed_bytes, attempt.sealed_sha256
    FROM exomem_cloud_exports AS export
    LEFT JOIN exomem_cloud_export_attempts AS attempt ON attempt.export_id = export.export_id
    WHERE export.export_id = ${exportId}::uuid AND export.cell_id = ${cellId}
  `;
  return (rows[0] as CloudExportRow | undefined) ?? null;
}

type LinkRow = CloudExportRow & {
  encrypted_exports_enrolled_at: Date | null;
  download_url: string | null;
  download_url_expires_at: Date | null;
  // The protected export's published version and the link the executor presigned for it.
  version_id: string | null;
  link_url: string | null;
  // Compared in SQL: the driver's Date drops the microseconds both times carry.
  link_answered: boolean;
};

async function readLinkRow(
  principal: CloudExportPrincipal,
  exportId: string
): Promise<LinkRow | null> {
  const { rows } = await executeExomemSql`
    /* exomem-cloud:export-link-read */
    SELECT export.export_id, export.recipient, export.requested_state, export.observed_state, export.error_code,
           export.archive_bytes, export.archive_sha256, export.ready_at, export.expires_at,
           export.created_at, cell.encrypted_exports_enrolled_at,
           export.download_url, export.download_url_expires_at,
           attempt.verified_at, attempt.link_expires_at, attempt.ended_at, attempt.sealed_bytes,
           attempt.sealed_sha256, attempt.version_id, attempt.link_url,
           COALESCE(export.link_issued_at >= export.link_requested_at, false) AS link_answered
    FROM exomem_cloud_exports AS export
    LEFT JOIN exomem_cloud_export_attempts AS attempt ON attempt.export_id = export.export_id
    JOIN exomem_cloud_cells AS cell ON cell.cell_id = export.cell_id
    JOIN exomem_tenants AS tenant ON tenant.id = cell.tenant_id
    WHERE export.export_id = ${exportId}::uuid
      AND cell.tenant_id = ${principal.tenantId}::uuid
      AND tenant.owner_user_id = ${principal.userId}::uuid
      AND tenant.status NOT IN ('deletion_pending', 'deleted')
      AND cell.desired_state <> 'deleted'
  `;
  return (rows[0] as LinkRow | undefined) ?? null;
}

/**
 * The one decision on whether an export may hand out a link, for the request
 * and for each poll while it waits: only a ready export does. The display rule
 * decides, so a link and the export row on Home never disagree.
 */
function assertLinkable(row: LinkRow, now: Date): void {
  const { state } = cloudExportDisplay(row, now);
  if (state === "expired") throw expired();
  if (row.recipient || row.encrypted_exports_enrolled_at) throw encryptionRequired();
  if (state !== "ready") throw notReady();
}

/** The link the controller issued, if it is an https URL; a log line never carries it. */
function httpsLink(url: string): string {
  if (URL.canParse(url) && new URL(url).protocol === "https:") return url;
  console.warn({ event: "exomem_cloud_export_link_invalid", reason: "not_https" });
  throw linkInvalid();
}

/**
 * The expiry the controller recorded for the link, if it is within the
 * promised lifetime. It checks the recorded expiry only: a signed URL that
 * itself lasts longer than its recorded expiry would still pass. When this
 * fires wrongly, on a controller clock far ahead, the owner's download fails
 * and the log line shows why.
 */
function cappedLinkExpiry(expiresAt: Date, now: Date): string {
  if (expiresAt.getTime() <= now.getTime() + LINK_LIFETIME_MS + LINK_CLOCK_SKEW_MS) {
    return expiresAt.toISOString();
  }
  console.warn({ event: "exomem_cloud_export_link_invalid", reason: "lifetime_too_long" });
  throw linkInvalid();
}

/**
 * The link of a published encrypted export, as the executor presigned it for the one version it
 * verified. It is served while the display says ready, so the link and Home never disagree, and it
 * is refused unless it names exactly the attempt's version.
 */
function protectedExportLink(
  row: LinkRow,
  now: Date,
  stagingHost: string | null
): CloudProtectedExportLink {
  if (row.requested_state === "superseded") throw expired();
  if (!row.recipient) throw notReady();
  const { state } = cloudExportDisplay(row, now);
  if (state === "expired") throw expired();
  if (state !== "ready") throw notReady();
  const link = cloudProtectedExportLink.safeParse({
    format: CLOUD_ENCRYPTED_EXPORT_FORMAT,
    export_id: row.export_id,
    version_id: row.version_id,
    ciphertext_bytes: Number(row.sealed_bytes),
    ciphertext_sha256: row.sealed_sha256,
    url: row.link_url,
  });
  if (!link.success) {
    console.warn({ event: "exomem_cloud_export_link_invalid", reason: "protected_link_shape" });
    throw linkInvalid();
  }
  if (stagingHost === null) {
    console.warn({ event: "exomem_cloud_export_link_invalid", reason: "staging_endpoint_unset" });
    throw linkInvalid();
  }
  if (new URL(link.data.url).host !== stagingHost) {
    console.warn({ event: "exomem_cloud_export_link_invalid", reason: "protected_link_host" });
    throw linkInvalid();
  }
  return link.data;
}

export type CloudExportLink =
  | { state: "issued"; url: string; url_expires_at: string }
  | { state: "protected"; link: CloudProtectedExportLink }
  | { state: "pending" };

/**
 * Asks the cell controller for a fresh 5-minute link and waits for it at most
 * `linkWaitMs`. A link counts only when the controller issued it at or after
 * the row's newest link request, which is this one or a later one, so a link
 * handed out earlier is never returned again.
 */
async function requestCloudExportLink(
  principal: CloudExportPrincipal,
  exportId: string,
  protectedLink: boolean,
  dependencies: CloudExportDependencies = {}
): Promise<CloudExportLink> {
  if (!validUuid(exportId)) throw notFound();
  if (protectedLink) {
    const row = await readLinkRow(principal, exportId);
    if (!row) throw notFound();
    return {
      state: "protected",
      link: protectedExportLink(row, new Date(), loadCloudExportStagingHost(dependencies.env)),
    };
  }
  const { rows } = await executeExomemSql`
    /* exomem-cloud:export-link-request */
    UPDATE exomem_cloud_exports AS export
    SET link_requested_at = now()
    FROM exomem_cloud_cells AS cell, exomem_tenants AS tenant
    WHERE export.export_id = ${exportId}::uuid
      AND cell.cell_id = export.cell_id
      AND tenant.id = cell.tenant_id
      AND cell.tenant_id = ${principal.tenantId}::uuid
      AND tenant.owner_user_id = ${principal.userId}::uuid
      AND tenant.status NOT IN ('deletion_pending', 'deleted')
      AND cell.desired_state <> 'deleted'
      AND export.requested_state = 'requested'
      AND export.recipient IS NULL
      AND cell.encrypted_exports_enrolled_at IS NULL
      AND export.observed_state = 'ready'
      AND export.expires_at > now()
    RETURNING export.export_id
  `;
  if (!rows[0]) {
    const row = await readLinkRow(principal, exportId);
    if (!row) throw notFound();
    assertLinkable(row, new Date());
    throw notReady();
  }
  const deadline = Date.now() + (dependencies.linkWaitMs ?? LINK_WAIT_MS);
  while (true) {
    const row = await readLinkRow(principal, exportId);
    if (!row) throw notFound();
    const now = new Date();
    assertLinkable(row, now);
    if (
      row.download_url &&
      row.download_url_expires_at &&
      row.download_url_expires_at > now &&
      row.link_answered
    ) {
      return {
        state: "issued",
        url: httpsLink(row.download_url),
        url_expires_at: cappedLinkExpiry(row.download_url_expires_at, now),
      };
    }
    if (Date.now() + LINK_POLL_MS > deadline) return { state: "pending" };
    await sleep(LINK_POLL_MS);
  }
}

const ENCRYPTED_EXPORT_FIELDS = {
  format: z.literal(CLOUD_ENCRYPTED_EXPORT_FORMAT),
  export_id: z.uuid(),
  recipient: cloudX25519Recipient,
  supersedes_export_id: z.uuid().optional(),
};
const CreateExportBody = z.union([
  z.strictObject({ export_id: z.uuid().optional() }),
  z.strictObject(ENCRYPTED_EXPORT_FIELDS),
]);
// With the tenant lock switch on, an encrypted export may carry the lock ceremony's proof and app
// codes (the next one only for a locked app); with it off the body is exactly the one above.
const LockCreateExportBody = z.union([
  z.strictObject({ export_id: z.uuid().optional() }),
  z.strictObject({
    ...ENCRYPTED_EXPORT_FIELDS,
    proof: CEREMONY_PROOF_BODY.optional(),
    totpCode: z.string().max(16).optional(),
    nextTotpCode: z.string().max(16).optional(),
  }),
]);
type CreateExportRequest = z.infer<typeof LockCreateExportBody>;
const ExportLinkBody = z.strictObject({
  format: z.literal(CLOUD_ENCRYPTED_EXPORT_FORMAT).optional(),
});

const EXPORT_HEADERS = {
  "cache-control": "private, no-store, max-age=0",
  "referrer-policy": "no-referrer",
};

function respond(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: EXPORT_HEADERS });
}

function errorResponse(error: unknown, request: Request, env?: EnvironmentSource): Response {
  const response = safeErrorResponse(error);
  for (const [name, value] of Object.entries(EXPORT_HEADERS)) response.headers.set(name, value);
  // A refused bearer tells the client where to authorize, as the import API does.
  if (
    error instanceof ExomemHostedError &&
    error.status === 401 &&
    request.headers.has("authorization")
  ) {
    response.headers.set("www-authenticate", cloudBearerChallenge(loadExomemCloudResource(env)));
  }
  return response;
}

/** `GET` and `POST /api/exomem/cloud/exports`. */
export async function handleCloudExportsRequest(
  request: Request,
  dependencies: CloudExportDependencies = {}
): Promise<Response> {
  try {
    if (!cloudExportsEnabled(dependencies.env)) throw notFound();
    const owner = await resolveCloudOwnerPrincipal(request, dependencies.env);
    if (request.method === "GET") return respond({ export: await readCloudExport(owner) });
    const body = (tenantLockEnabled() ? LockCreateExportBody : CreateExportBody).safeParse(
      request.body ? await readBoundedJsonRequest(request, 1024) : {}
    );
    if (!body.success) throw exomemErrors.invalidRequest();
    const result = await createCloudExport(owner, body.data, dependencies.env);
    return respond({ export: result.export }, result.created ? 201 : 200);
  } catch (error) {
    return errorResponse(error, request, dependencies.env);
  }
}

/** `POST /api/exomem/cloud/exports/{exportId}/link`. */
export async function handleCloudExportLinkRequest(
  request: Request,
  exportId: string,
  dependencies: CloudExportDependencies = {}
): Promise<Response> {
  try {
    if (!cloudExportsEnabled(dependencies.env)) throw notFound();
    const owner = await resolveCloudOwnerPrincipal(request, dependencies.env);
    const body = ExportLinkBody.safeParse(
      request.body ? await readBoundedJsonRequest(request, 1024) : {}
    );
    if (!body.success) throw exomemErrors.invalidRequest();
    if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.ownerProviderCallTenant, owner.tenantId)))
      throw exomemErrors.rateLimited();
    const link = await requestCloudExportLink(
      owner,
      exportId.toLowerCase(),
      body.data.format === CLOUD_ENCRYPTED_EXPORT_FORMAT,
      dependencies
    );
    if (link.state === "protected") return respond(link.link);
    return link.state === "issued"
      ? respond({ url: link.url, url_expires_at: link.url_expires_at })
      : respond({ state: "pending" }, 202);
  } catch (error) {
    return errorResponse(error, request, dependencies.env);
  }
}
