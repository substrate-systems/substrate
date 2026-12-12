import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import {
  isTenantLockNoticeChange,
  isTenantLockWaitOperation,
  type TenantLockNoticeChange,
  type TenantLockWaitOperation,
} from "@/lib/exomem/tenant-lock-notice-copy";
import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import { enqueueExomemEmail } from "./email-outbox";
import { executeExomemSql, type ExomemSql } from "./db";
import { exomemErrors } from "./errors";

export type TenantLockNoticeAccount = {
  tenantId: string;
  email: string;
  timeZone: string | null;
  emailScheme: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
};

export type TenantLockHomeNotice = {
  noticeId: string;
  change: TenantLockNoticeChange;
  /** The request's operation, for the request changes; null on the others. */
  operation: TenantLockWaitOperation | null;
  occurredAt: string;
  retryAt: string | null;
};

export const TENANT_LOCK_HOME_NOTICE_LIMIT = 5;

/** Queues one tenant-lock notice in the transaction that records its fact. */
export async function queueTenantLockNotice(
  tx: ExomemSql,
  account: TenantLockNoticeAccount,
  notice: {
    change: TenantLockNoticeChange;
    dedupeKey: string;
    retryAt?: Date | null;
    operation?: TenantLockWaitOperation | null;
  }
): Promise<void> {
  const operation = notice.operation ?? null;
  const dedupeKey = `tenant_lock_notice:${notice.dedupeKey}`;
  await enqueueExomemEmail(tx, {
    kind: "tenant_lock_notice",
    dedupeKey,
    tenantId: account.tenantId,
    recipient: account.email,
    recipientTimeZone: account.timeZone,
    recipientEmailScheme: account.emailScheme,
    recipientThemeChoice: account.themeChoice ?? null,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    payload: {
      version: 1,
      tenantId: account.tenantId,
      change: notice.change,
      occurredAt: new Date().toISOString(),
      retryAt: notice.retryAt?.toISOString() ?? null,
      operation,
    },
  });
  await tx`
    /* exomem:tenant-lock-home-notice */
    INSERT INTO exomem_tenant_lock_home_notices (tenant_id, change, operation, dedupe_key, retry_at)
    VALUES (
      ${account.tenantId}::uuid, ${notice.change}, ${operation}, ${dedupeKey},
      ${notice.retryAt ?? null}
    )
    ON CONFLICT (dedupe_key) DO NOTHING
  `;
}

function isoTime(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** The owner's unseen Home notices, newest first. */
export async function listTenantLockHomeNotices(tenantId: string): Promise<TenantLockHomeNotice[]> {
  const { rows } = await executeExomemSql`
    /* exomem:tenant-lock-home-notices-list */
    SELECT notice_id, change, operation, occurred_at, retry_at
    FROM exomem_tenant_lock_home_notices
    WHERE tenant_id = ${tenantId}::uuid AND seen_at IS NULL
    ORDER BY occurred_at DESC, notice_id
    LIMIT ${TENANT_LOCK_HOME_NOTICE_LIMIT}
  `;
  const notices: TenantLockHomeNotice[] = [];
  for (const row of rows) {
    const occurredAt = isoTime(row.occurred_at);
    if (
      typeof row.notice_id !== "string" ||
      !isTenantLockNoticeChange(row.change) ||
      occurredAt === null
    ) {
      continue;
    }
    const retryAt = row.retry_at === null ? null : isoTime(row.retry_at);
    notices.push({
      noticeId: row.notice_id,
      change: row.change,
      operation: isTenantLockWaitOperation(row.operation) ? row.operation : null,
      occurredAt,
      retryAt,
    });
  }
  return notices;
}

/** Marks one of the owner session's own unseen notices seen. Another tenant's id is absent here. */
export async function dismissTenantLockHomeNotice(
  session: { tenantId: string },
  noticeId: string
): Promise<void> {
  const { rows } = await executeExomemSql`
    /* exomem:tenant-lock-home-notice-dismiss */
    UPDATE exomem_tenant_lock_home_notices
    SET seen_at = now()
    WHERE notice_id = ${noticeId}::uuid
      AND tenant_id = ${session.tenantId}::uuid
      AND seen_at IS NULL
    RETURNING notice_id
  `;
  if (rows.length !== 1) throw exomemErrors.notFound();
}
