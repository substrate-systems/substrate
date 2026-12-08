import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import type { TenantLockNoticeChange } from "@/lib/email-templates/exomem-tenant-lock";
import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import { enqueueExomemEmail } from "./email-outbox";
import type { ExomemSql } from "./db";

type NoticeAccount = {
  tenantId: string;
  email: string;
  timeZone: string | null;
  emailScheme: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
};

/** Queues one tenant-lock notice in the transaction that records its fact. */
export async function queueTenantLockNotice(
  tx: ExomemSql,
  account: NoticeAccount,
  notice: { change: TenantLockNoticeChange; dedupeKey: string; retryAt?: Date | null }
): Promise<void> {
  await enqueueExomemEmail(tx, {
    kind: "tenant_lock_notice",
    dedupeKey: `tenant_lock_notice:${notice.dedupeKey}`,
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
    },
  });
}
