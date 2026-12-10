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

/**
 * What a request without an unlock secret runs, in the words its notices use. Migration 0121's
 * CHECK holds the same closed set, so a value added here fails until it is added there too.
 */
const WAIT_OPERATION_WORDS = { rekey: "re-key", export: "export", delete: "delete" } as const;
export type TenantLockWaitOperation = keyof typeof WAIT_OPERATION_WORDS;

export function isTenantLockWaitOperation(value: unknown): value is TenantLockWaitOperation {
  return typeof value === "string" && Object.hasOwn(WAIT_OPERATION_WORDS, value);
}

export function tenantLockWaitOperationWords(operation: TenantLockWaitOperation): string {
  return WAIT_OPERATION_WORDS[operation];
}

// A request's notice names its operation; a notice stored before it carried one names all three.
const ANY_WAIT_OPERATION = "export, delete or re-key";

const NOTICE_SENTENCES: Record<TenantLockNoticeChange, (operation: string) => string> = {
  lock_enabled: () => "Your Evermatter cell is now locked so only your saved secrets can open it.",
  password_paused: () =>
    "After too many wrong password checks, password unlock is paused for 24 hours. Your passkeys and recovery code still unlock your Evermatter.",
  wrap_added: () => "A new way to unlock your Evermatter was saved.",
  wrap_removed: () => "A way to unlock your Evermatter was removed.",
  export_started: () => "An export of your locked Evermatter was started.",
  wait_started: (operation) =>
    `Someone asked to ${operation} your locked Evermatter without an unlock secret. It waits before it can run, and any unlock in Home cancels it.`,
  wait_due: (operation) =>
    `A request to ${operation} your locked Evermatter without an unlock secret can now run. Any unlock in Home still cancels it.`,
  wait_cancelled: (operation) => `A waiting request to ${operation} your Evermatter was cancelled.`,
  wait_used: (operation) => `A request that waited was used to ${operation} your Evermatter.`,
};

/**
 * Whether the change also rides the gateway's account notice to assistants for the configured
 * hours after it. Every custody change made by a ceremony or a used wait does; a live wait has its
 * own notice, and a password pause is no custody change.
 */
const TENANT_LOCK_NOTICE_IN_REPLIES: Record<TenantLockNoticeChange, boolean> = {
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
  return typeof value === "string" && Object.hasOwn(NOTICE_SENTENCES, value);
}

/** The notice's sentence; `operation` is the request's own, for the request changes. */
export function tenantLockNoticeSentence(
  change: TenantLockNoticeChange,
  operation: TenantLockWaitOperation | null = null
): string {
  return NOTICE_SENTENCES[change](operation ? WAIT_OPERATION_WORDS[operation] : ANY_WAIT_OPERATION);
}
