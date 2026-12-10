/** The tenant-lock notice vocabulary shared by the email, the control plane and Home. */

export type TenantLockNoticeChange =
  | "lock_enabled"
  | "password_paused"
  | "wrap_added"
  | "wrap_removed"
  | "export_started"
  | "wait_started"
  | "wait_due"
  | "wait_cancelled"
  | "wait_used";

export const TENANT_LOCK_NOTICE_SENTENCES: Record<TenantLockNoticeChange, string> = {
  lock_enabled: "Your Evermatter cell is now locked so only your saved secrets can open it.",
  password_paused:
    "After too many wrong password checks, password unlock is paused for 24 hours. Your passkeys and recovery code still unlock your Evermatter.",
  wrap_added: "A new way to unlock your Evermatter was saved.",
  wrap_removed: "A way to unlock your Evermatter was removed.",
  export_started: "An export of your locked Evermatter was started.",
  wait_started:
    "Someone asked to export, delete or re-key your locked Evermatter without an unlock secret. It waits before it can run, and any unlock in Home cancels it.",
  wait_due:
    "A request to export, delete or re-key your locked Evermatter without an unlock secret can now run. Any unlock in Home still cancels it.",
  wait_cancelled: "A waiting request to export, delete or re-key your Evermatter was cancelled.",
  wait_used: "A request that waited was used to export, delete or re-key your Evermatter.",
};

/**
 * Whether the change also rides the gateway's account notice to assistants for the configured
 * hours after it. Every custody change made by a ceremony or a used wait does; a live wait has its
 * own notice, and a password pause is no custody change.
 */
export const TENANT_LOCK_NOTICE_IN_REPLIES: Record<TenantLockNoticeChange, boolean> = {
  lock_enabled: true,
  password_paused: false,
  wrap_added: true,
  wrap_removed: true,
  export_started: true,
  wait_started: false,
  wait_due: false,
  wait_cancelled: true,
  wait_used: true,
};

export function tenantLockReplyNoticeChanges(): TenantLockNoticeChange[] {
  return (Object.keys(TENANT_LOCK_NOTICE_IN_REPLIES) as TenantLockNoticeChange[]).filter(
    (change) => TENANT_LOCK_NOTICE_IN_REPLIES[change]
  );
}

export function isTenantLockNoticeChange(value: unknown): value is TenantLockNoticeChange {
  return typeof value === "string" && Object.hasOwn(TENANT_LOCK_NOTICE_SENTENCES, value);
}

export function tenantLockNoticeSentence(change: TenantLockNoticeChange): string {
  return TENANT_LOCK_NOTICE_SENTENCES[change];
}
