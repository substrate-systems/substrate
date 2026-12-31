/**
 * Exomem Cloud Home status (item 6 / task 3.7, `adopt-exomem-cloud-plain-cells`).
 *
 * `/api/exomem/status` (status/route.ts) returns this `LifecycleStatus` --
 * state, code, retryable -- and the browser's home-client.tsx and
 * home-state.ts render it.
 *
 * Reads only `exomem_cloud_cells` (desired_state, observed_state, ready,
 * last_error_code, hold_kind and the measured disk use) and
 * `exomem_entitlements.source_state`, to distinguish an unpaid invite from a
 * suspended cell -- never memory content, which this table has none of.
 */

import { executeExomemSql } from "./db";
import { awaitsFirstPayment } from "./entitlements";
import { cloudImportAvailable } from "../exomem/cloud-import-contract";

export type LifecycleStatus = {
  state:
    | "awaiting_payment"
    | "preparing"
    | "ready"
    | "degraded"
    | "suspended"
    | "deletion_pending"
    | "deleted";
  // Every code the mapper below can return; the status route sends it as is.
  code:
    | "TENANT_PREPARING"
    | "PAYMENT_REQUIRED"
    | "CELL_PREPARING"
    | "CELL_READY"
    | "CELL_NOT_READY"
    | "CELL_PAUSED_FOR_EXPORT"
    | "CELL_PAUSED_FOR_HOLD"
    | "CELL_RETURNING"
    | "EXOMEM_SUSPENDED"
    | "EXOMEM_DELETED";
  requestId?: string;
  retryable: boolean;
};

type CloudCellStatusRow = {
  desired_state: "running" | "read_only" | "stopped" | "deleted";
  observed_state:
    | "pending"
    | "provisioning"
    | "running"
    | "read_only"
    | "stopping"
    | "stopped"
    | "deleting"
    | "deleted"
    | "failed"
    | null;
  ready: boolean;
  last_error_code: string | null;
  // cellctl's hold on the volume; `export` since migration 0066.
  hold_kind?: string | null;
  /** cellctl records an image only from a runtime that served, and keeps it from then on. */
  has_served?: boolean;
  source_state: string | null;
  /** The release tag of the image this cell is observed running; null when the history maps none. */
  running_release?: string | null;
};

/**
 * The cell's measured disk use (task 5.5): the latest backup or export Job's
 * report, never a plan allowance. Unknown until a Job has reported.
 */
export type CloudStorageObservation =
  | {
      state: "known";
      used_bytes: number;
      filesystem_bytes: number;
      observed_at: string;
      media?: CloudMediaStorage;
    }
  | { state: "unknown"; media?: CloudMediaStorage };

/**
 * A cell with a media store reports two figures, each against its own limit: the vault
 * against the volume, and the stored originals against the allowance (migration 0096).
 * One that cellctl could not read is unknown, never zero. `media` is absent on a cell
 * that has no media store, whose storage is the whole-volume figure above.
 */
export type CloudMediaStorage = {
  observed_at: string;
  vault: CloudMediaFigure;
  media: CloudMediaFigure;
};
export type CloudMediaFigure =
  | { state: "known"; used_bytes: number; limit_bytes: number }
  | { state: "unknown" };

type CloudCellUsageRow = {
  desired_state: CloudCellStatusRow["desired_state"];
  used_bytes: string | null;
  filesystem_bytes: string | null;
  usage_observed_at: Date | null;
  vault_used_bytes: string | null;
  media_used_bytes: string | null;
  media_allowance_bytes: string | null;
  media_usage_observed_at: Date | null;
  custody_observation: Record<string, unknown> | null;
  content_keys_retired_at: Date | null;
  last_live_key_destroyed_at: Date | null;
  key_retention_sources: unknown[] | null;
  keys_expire_at: Date | null;
  backup_hidden_at: Date | null;
  backup_absent_at: Date | null;
  node_snapshots_cleared_at: Date | null;
};

export type CloudCustodyObservation = {
  observation: Record<string, unknown> | null;
  content_keys_retired_at: string | null;
  last_live_key_destroyed_at: string | null;
  retention_sources: unknown[] | null;
  keys_expire_at: string | null;
  /** Forecast for the backup bucket. The backup_absent_at field records confirmed absence. */
  backup_expires_at: string | null;
  backup_hidden_at: string | null;
  backup_absent_at: string | null;
  node_snapshots_cleared_at: string | null;
  copies: CloudCopiesStatus | null;
};

/**
 * Whether a deleted cell's platform copies have expired (Exomem make-cloud-cells-operator-resistant,
 * D2 and D7). It never says the keys are destroyed: bytes of an updated row or a freed datastore
 * page can outlive the date. `expire_at` null means the date is unknown. `may_remain_in` names the
 * platform backups, by the source kinds cellctl recorded, that can still hold copies; null when
 * cellctl recorded no sources, because then nothing says which backups exist.
 */
export type CloudCopiesStatus =
  | { state: "expired"; expired_at: string }
  | { state: "pending"; expire_at: string | null; may_remain_in: string[] | null };

type CloudCopiesRow = Pick<
  CloudCellUsageRow,
  | "last_live_key_destroyed_at"
  | "key_retention_sources"
  | "keys_expire_at"
  | "backup_absent_at"
  | "node_snapshots_cleared_at"
>;

function recordedSourceKinds(sources: unknown[] | null): string[] | null {
  if (!Array.isArray(sources)) return null;
  const kinds = new Set<string>();
  for (const source of sources) {
    const kind = (source as { kind?: unknown } | null)?.kind;
    if (typeof kind === "string") kinds.add(kind);
  }
  return [...kinds].sort();
}

/**
 * cellctl's keys_expire_at is a forecast. The copies have expired once it has passed and cellctl's
 * own listings found no file version under the cell's prefix in its backup and media buckets
 * (backup_absent_at) and no node-local datastore snapshot older than the last live key
 * (node_snapshots_cleared_at). The expiry is dated by the latest of the three, so the status never
 * dates it before a moment at which it still named a store that could hold copies.
 */
export function mapCloudCellToCopies(
  row: CloudCopiesRow | undefined,
  now: Date
): CloudCopiesStatus | null {
  // Until the last live key is gone there is nothing to expire.
  if (!row?.last_live_key_destroyed_at) return null;
  const expireAt = row.keys_expire_at;
  if (expireAt === null || expireAt.getTime() > now.getTime()) {
    return {
      state: "pending",
      expire_at: expireAt?.toISOString() ?? null,
      may_remain_in: recordedSourceKinds(row.key_retention_sources),
    };
  }
  // After the date every window has ended, so only a store whose listing has not come back empty
  // can still hold copies. The two kind tokens are the chart schema's closed enum of sources.
  const { backup_absent_at: backupsAbsent, node_snapshots_cleared_at: snapshotsCleared } = row;
  if (backupsAbsent === null || snapshotsCleared === null) {
    const unconfirmed = [
      ...(snapshotsCleared === null ? ["cluster_datastore"] : []),
      ...(backupsAbsent === null ? ["object_versions"] : []),
    ];
    return { state: "pending", expire_at: expireAt.toISOString(), may_remain_in: unconfirmed };
  }
  const expiredAt = Math.max(
    expireAt.getTime(),
    backupsAbsent.getTime(),
    snapshotsCleared.getTime()
  );
  return { state: "expired", expired_at: new Date(expiredAt).toISOString() };
}

/**
 * A cell on its way up for the first time: the one case where "Setting up" is true, and where
 * the "ready" email, sent once per cell, is still to come.
 */
export function isFirstStart(status: Pick<LifecycleStatus, "code">): boolean {
  return status.code === "CELL_PREPARING" || status.code === "TENANT_PREPARING";
}

export function mapCloudCellToLifecycleStatus(
  row: CloudCellStatusRow | undefined
): LifecycleStatus {
  // No cell row at all is not a state D1 ever leaves a Cloud-admitted tenant
  // in -- redeemCloudInviteAtomic and admitFirstCloudOAuthInviteAtomic both
  // create the row in the same transaction as the tenant itself. Treat it as
  // "preparing" defensively rather than surfacing an internal inconsistency.
  if (!row) return { state: "preparing", code: "TENANT_PREPARING", retryable: true };
  if (row.desired_state === "deleted") {
    return { state: "deleted", code: "EXOMEM_DELETED", retryable: false };
  }
  // D1: a paid invite's cell starts `stopped` and stays that way, holding its
  // capacity slot, until checkout completes -- distinct from a cell stopped
  // by manual suspension or a complimentary revocation, which never awaits a
  // first payment. A started checkout (`checkout_pending`) still awaits it.
  if (awaitsFirstPayment(row.source_state)) {
    return { state: "awaiting_payment", code: "PAYMENT_REQUIRED", retryable: false };
  }
  if (row.desired_state === "stopped") {
    return { state: "suspended", code: "EXOMEM_SUSPENDED", retryable: false };
  }
  // From here, desired_state is "running" or "read_only" (D4's allow/allow or
  // allow/deny branches) -- the tenant is entitled to the cell existing.
  if (row.observed_state === "failed" || row.last_error_code) {
    return { state: "degraded", code: "CELL_NOT_READY", retryable: true };
  }
  // A hold stops the runtime: cellctl stops the cell (observed `stopping`,
  // then `stopped`) until the held work ends, and it reports `stopping` again
  // once it releases the hold, before the cell starts. None of this is a
  // fault. The owner asked for an export, so its pause has its own code; a
  // backup, upgrade, restore or import hold, and the `stopping` after any
  // hold, is maintenance that ends by itself.
  if (row.hold_kind === "export" && !row.ready) {
    return { state: "degraded", code: "CELL_PAUSED_FOR_EXPORT", retryable: true };
  }
  if ((row.hold_kind && !row.ready) || row.observed_state === "stopping") {
    return { state: "degraded", code: "CELL_PAUSED_FOR_HOLD", retryable: true };
  }
  if (row.observed_state === row.desired_state && row.ready) {
    return { state: "ready", code: "CELL_READY", retryable: false };
  }
  if (
    row.observed_state === null ||
    row.observed_state === "pending" ||
    row.observed_state === "provisioning" ||
    // A payment or a resumed subscription: the cell still reads `stopped` until cellctl's next pass.
    row.observed_state === "stopped"
  ) {
    // It starts again: after an export, a backup or a resubscription. This has no deadline.
    if (row.has_served) return { state: "degraded", code: "CELL_RETURNING", retryable: true };
    return { state: "preparing", code: "CELL_PREPARING", retryable: true };
  }
  // Any other observed/desired mismatch (e.g. deleting, while desired_state
  // calls for the cell to be live) is a controller-side anomaly.
  return { state: "degraded", code: "CELL_NOT_READY", retryable: true };
}

function mediaFigure(used: string | null, limit: string | null): CloudMediaFigure {
  if (used === null || limit === null) return { state: "unknown" };
  const usedBytes = Number(used);
  const limitBytes = Number(limit);
  // A size past JSON's exact integer range would be shown rounded; say unknown instead.
  if (!Number.isSafeInteger(usedBytes) || !Number.isSafeInteger(limitBytes)) {
    return { state: "unknown" };
  }
  return { state: "known", used_bytes: usedBytes, limit_bytes: limitBytes };
}

/** Migration 0096's CHECK ties every figure to its read time, so no time means no media store. */
function mapCloudCellToMediaStorage(row: CloudCellUsageRow): CloudMediaStorage | undefined {
  if (!row.media_usage_observed_at) return undefined;
  return {
    observed_at: row.media_usage_observed_at.toISOString(),
    vault: mediaFigure(row.vault_used_bytes, row.filesystem_bytes),
    media: mediaFigure(row.media_used_bytes, row.media_allowance_bytes),
  };
}

function mapCloudCellToStorage(row: CloudCellUsageRow | undefined): CloudStorageObservation {
  if (!row || row.desired_state === "deleted") return { state: "unknown" };
  const media = mapCloudCellToMediaStorage(row);
  const withMedia = <T extends CloudStorageObservation>(storage: T): T =>
    media ? { ...storage, media } : storage;
  if (row.used_bytes === null || row.filesystem_bytes === null || !row.usage_observed_at) {
    return withMedia({ state: "unknown" });
  }
  const used = Number(row.used_bytes);
  const total = Number(row.filesystem_bytes);
  // A size past JSON's exact integer range would be shown rounded; say unknown instead.
  if (!Number.isSafeInteger(used) || !Number.isSafeInteger(total)) {
    return withMedia({ state: "unknown" });
  }
  return withMedia({
    state: "known",
    used_bytes: used,
    filesystem_bytes: total,
    observed_at: row.usage_observed_at.toISOString(),
  });
}

async function readNewestCloudCell(
  tenantId: string
): Promise<(CloudCellStatusRow & CloudCellUsageRow) | undefined> {
  const { rows } = await executeExomemSql`
    /* exomem-cloud:home-status */
    SELECT cell.desired_state, cell.observed_state, cell.ready, cell.last_error_code,
           cell.hold_kind, cell.observed_image IS NOT NULL AS has_served, cell.used_bytes, cell.filesystem_bytes, cell.usage_observed_at,
           cell.vault_used_bytes, cell.media_used_bytes, cell.media_allowance_bytes,
           cell.media_usage_observed_at,
           cell.custody_observation, cell.content_keys_retired_at, cell.last_live_key_destroyed_at,
           cell.key_retention_sources, cell.keys_expire_at, cell.backup_hidden_at,
           cell.backup_absent_at, cell.node_snapshots_cleared_at,
           (SELECT history.release_tag FROM exomem_cloud_image_history AS history
             WHERE history.image = cell.observed_image) AS running_release,
           entitlement.source_state
    FROM exomem_cloud_cells AS cell
    LEFT JOIN exomem_entitlements AS entitlement ON entitlement.tenant_id = cell.tenant_id
    WHERE cell.cell_id = COALESCE(
      exomem_cloud_active_cell_id(${tenantId}::uuid),
      -- A deleted account still reports the custody and expiry of its newest cell.
      (SELECT newest.cell_id FROM exomem_cloud_cells AS newest
        WHERE newest.tenant_id = ${tenantId}::uuid ORDER BY newest.created_at DESC LIMIT 1)
    )
  `;
  return rows[0] as (CloudCellStatusRow & CloudCellUsageRow) | undefined;
}

export async function getOwnerCloudStatus(tenantId: string): Promise<LifecycleStatus> {
  return mapCloudCellToLifecycleStatus(await readNewestCloudCell(tenantId));
}

/** The status poll's database-only facts: lifecycle and measured storage. */
export async function getOwnerCloudHomeStatus(tenantId: string): Promise<{
  status: LifecycleStatus;
  storage: CloudStorageObservation;
  importAvailable: boolean;
  custody: CloudCustodyObservation;
  runningRelease: string | null;
}> {
  const row = await readNewestCloudCell(tenantId);
  const recordedExpiry = row?.custody_observation?.backup_expires_at;
  const backupExpiry =
    row?.desired_state === "deleted" &&
    row.last_live_key_destroyed_at &&
    typeof recordedExpiry === "string"
      ? new Date(recordedExpiry)
      : null;
  return {
    runningRelease: row?.running_release ?? null,
    status: mapCloudCellToLifecycleStatus(row),
    storage: mapCloudCellToStorage(row),
    importAvailable: cloudImportAvailable(row?.desired_state),
    custody: {
      observation: row?.custody_observation ?? null,
      content_keys_retired_at: row?.content_keys_retired_at?.toISOString() ?? null,
      last_live_key_destroyed_at: row?.last_live_key_destroyed_at?.toISOString() ?? null,
      retention_sources: row?.key_retention_sources ?? null,
      keys_expire_at: row?.keys_expire_at?.toISOString() ?? null,
      backup_expires_at:
        backupExpiry && Number.isFinite(backupExpiry.getTime()) ? backupExpiry.toISOString() : null,
      backup_hidden_at: row?.backup_hidden_at?.toISOString() ?? null,
      backup_absent_at: row?.backup_absent_at?.toISOString() ?? null,
      node_snapshots_cleared_at: row?.node_snapshots_cleared_at?.toISOString() ?? null,
      copies: mapCloudCellToCopies(row, new Date()),
    },
  };
}
