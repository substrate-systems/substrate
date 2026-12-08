/** The tenant-lock notice vocabulary shared by the email, the control plane and Home. */

export type TenantLockNoticeChange =
  | "lock_enabled"
  | "password_paused"
  | "wrap_added"
  | "wrap_removed";

export const TENANT_LOCK_NOTICE_SENTENCES: Record<TenantLockNoticeChange, string> = {
  lock_enabled: "Your Evermatter cell is now locked so only your saved secrets can open it.",
  password_paused:
    "After too many wrong password checks, password unlock is paused for 24 hours. Your passkeys and recovery code still unlock your Evermatter.",
  wrap_added: "A new way to unlock your Evermatter was saved.",
  wrap_removed: "A way to unlock your Evermatter was removed.",
};

export function isTenantLockNoticeChange(value: unknown): value is TenantLockNoticeChange {
  return typeof value === "string" && Object.hasOwn(TENANT_LOCK_NOTICE_SENTENCES, value);
}

export function tenantLockNoticeSentence(change: TenantLockNoticeChange): string {
  return TENANT_LOCK_NOTICE_SENTENCES[change];
}
