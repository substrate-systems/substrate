// The words of Home's tenant-lock screens. Names, dates and counts arrive as arguments; a
// number that depends on deployment configuration is computed by the caller from lock status.

import type { HomeWaitOperation, TenantLockWait, TenantLockWaitOperation } from "./lock-api";

export const lockCopy = {
  sectionTitle: "Tenant lock",
  summaryOn: "On",
  summaryWait: {
    waiting: (until: string) => `On · a request waits until ${until}`,
    matured: (until: string) => `On · a request can run until ${until}`,
  } satisfies Record<TenantLockWait["state"], (until: string) => string>,
  summaryOff: "Off",
  readFailed: "Tenant-lock settings can’t be read right now.",
  retry: "Try again",
  offBody: "Only you hold the keys. Evermatter keeps no copy.",
  offWarning: "Lose every unlock method and the recovery code, and nobody can open your memory.",
  start: "Set up the lock",
  continueSetup: "Continue setup",
  interruptedSetup:
    "The earlier unfinished setup will be replaced, and its recovery code will no longer work.",
  startFreshSetup: "Start fresh setup",
  onTitle: "Tenant lock is on",
  lockedBody: "The vault is locked. Unlock it with a passkey, password or code.",
  unlockedBody: "The vault key is unwrapped in this browser only; the cell is not serving from it.",
  unlock: "Unlock…",
  manage: "Manage…",
  cancel: "Cancel",
  back: "Back",
  continue: "Continue",
  done: "Done",
  close: "Close",
  copy: "Copy",
  copied: "Copied",
  download: "Download",
  working: "Working…",
  failed: "That didn’t finish. Try again.",
  lostReply: "Can’t reach Evermatter. Check the status before trying again.",
  /** After a lost answer: a read that lacks the change does not prove that it will not come. */
  notSavedYet: "That isn’t saved yet, but it still may be. Try again.",
  retryAction: "Try again",

  warningTitle: "Before you lock your vault",
  warningBody:
    "The lock leaves Evermatter no copy of the vault keys. If you lose every unlock method and the recovery code, nobody — including Evermatter — can open the vault.",
  // A recovery or contact code signs the owner back in and unlocks the cell, so losing the only
  // sign-in factor device (a passkey or the authenticator app) loses the vault only with every
  // code gone too: then no factor check can start a request. The factors card shows the same line.
  onlySignInFactorLoss:
    "If you lose the device that holds your only passkey or authenticator app, your recovery or contact code signs you in again, and without a code you can’t start a request and the vault is lost; a second sign-in factor on another device lets you start one.",
  warningSession:
    "Keep the recovery code offline and separate from your email. Anyone with that code and access to your email can read your memory.",
  acknowledge: "I understand the vault can be lost",
  acknowledging: "Registering the lock key…",

  recoveryTitle: "Save your recovery code",
  recoveryBody:
    "This is the one secret that survives the loss of every unlock method. Download the file and print or copy the same text.",
  printableTitle: "Print or copy this text",
  saved: "I saved it",

  confirmTitle: "Confirm the saved code",
  contactSetupTitle: "Replace the contact code",
  confirmBody: "Type the code exactly as you saved it, or upload the file you downloaded.",
  codeLabel: "Recovery code",
  uploadLabel: "Or choose the saved file",
  confirm: "Check the saved code",
  confirming: "Checking…",
  confirmWrong: "That doesn’t match the code you were given. Check what you saved.",
  codeFileUnreadable: "That file doesn’t contain a readable Code line.",

  methodTitle: "Choose your first unlock method",
  guessingDisclosure: (floor: string) =>
    `A password must be strong enough to resist offline guessing. Home refuses passwords below about ${floor} estimated guesses because Evermatter’s stored check key can be attacked offline.`,
  passkeyMethod: "Use a PRF passkey",
  passkeyDetail:
    "Recommended when your passkey provider supports PRF. Two unlock checks prove it before anything is stored.",
  passwordMethod: "Use an unlock password",
  passwordDetail:
    "Works without a PRF passkey. Choose a long password you do not use anywhere else.",
  passwordTitle: "Choose an unlock password",
  passwordLabel: "Unlock password",
  passwordAgainLabel: "Type it again",
  passwordSet: "Set the password",
  passwordSetting: "Setting the password…",
  passwordMismatch: "The two entries don’t match.",
  passwordWeak: "That password is too easy to guess. Make it longer and less predictable.",
  passwordUnavailable: "This password can’t be used. Try another one.",
  passkeyChooseTitle: "Choose the passkey",
  passkeyUntested: "Untested with this browser. Your recovery code is the backup.",
  passkeyWorking: "Waiting for your passkey…",
  passkeyFailed: "That passkey could not be enrolled. Try another passkey or use a password.",
  noPasskeys:
    "No active passkey is available on this account. Use a password, or add a passkey in Sign-in first.",

  emailTitle: "Check your email",
  emailBody: (email: string | null) =>
    email
      ? `Before the lock turns on, we sent a fresh code to ${email}.`
      : "Before the lock turns on, we sent a fresh code to your email.",
  emailLabel: "Email code",
  emailCheck: "Turn on the lock",
  emailChecking: "Turning on…",
  emailWrong: "That code didn’t work. Check it and try again.",
  emailSendFailed: "The email code could not be sent. Try again.",
  resend: "Send a new code",
  totpLabel: "Authenticator app code",
  totpHint:
    "A fresh 6-digit code from your authenticator app. Each step needs its own code; if one was just accepted, wait for the next code.",
  totpPairHint: "The app is locked. Enter the code it shows now.",
  totpNextLabel: "The next code",
  totpNextHint: "Wait for the app to show its next code, then type it.",

  enabledTitle: "Tenant lock is on",
  enabledBody:
    "The platform no longer holds a copy of the vault keys. Keep your recovery code safe.",

  unlockTitle: "Unlock your vault",
  unlockBody:
    "Choose how to unlock. The secret stays in this browser; the platform serves only its wrap after the check.",
  usePasskey: "Use a passkey",
  usePassword: "Use a password",
  useRecoveryCode: "Use the recovery code",
  useContactCode: "Use the contact code",
  passwordUnlockLabel: "Unlock password",
  unlockAction: "Unlock",
  unlocking: "Unlocking…",
  unlockWrong: "That didn’t unlock the vault. Check it and try again.",
  unlockPaused: (until: string | null) =>
    until
      ? `Password unlock is paused until ${until}. Use a passkey or a code.`
      : "Password unlock is paused for now. Use a passkey or a code.",
  unlockedTitle: "Vault open in this browser",
  codeUnlockLabel: "Recovery or contact code",

  manageTitle: "Manage the tenant lock",
  methodsTitle: "Unlock methods",
  recoveryRow: "Recovery code",
  contactRow: "Contact code",
  passwordRow: "Unlock password",
  passkeyRow: (name: string | null | undefined) => name || "Passkey",
  revokedPasskey: "sign-in passkey revoked",
  remove: "Remove",
  removing: "Removing…",
  addPassword: "Add or replace the password",
  addPasskey: "Add a passkey",
  replaceRecovery: "Replace the recovery code",
  replaceContact: "Add or replace the contact code",
  codeReplaceBody: (kind: "recovery" | "contact") =>
    kind === "recovery"
      ? "Save the new recovery code before it replaces the old one. The old code stops working when this finishes."
      : "Save the new contact code and give it to the person you trust. Any old contact code stops working when this finishes.",
  codeReplaceConfirm: (kind: "recovery" | "contact") =>
    kind === "recovery" ? "Type the new recovery code" : "Type the new contact code",
  codeSavedContinue: "I saved the new code",
  newCodeNotConfirmed: "The new code isn’t confirmed yet. Keep every code you have and try again.",
  lockNotOnYet:
    "The lock isn’t on yet, but it may still turn on. Keep the codes you saved and try again.",
  lockFromElsewhere:
    "The lock was turned on in another window. Use the codes you saved there, not the ones from here.",
  emailCodeSpent: "This code no longer works. Send a new one.",
  addMethodFailed: "The unlock method could not be added. Try again.",
  removeLastUnlock:
    "A locked vault needs at least one working unlock method. Add another before removing this one.",
  removeRecovery: "The recovery-code wrap can be replaced, but it can’t be removed.",
  notReady:
    "The lock is not ready to turn on yet. Finish the recovery code and an unlock method first.",
  proofRefused: "The platform refused the proof. Start this step again.",
  authenticatorPairRequired:
    "Your authenticator app is locked. Enter the code it shows now and the next one.",
  sessionInvalid: "Your sign-in expired. Sign in again.",
  notCurrent: "Not current: the last read failed.",

  // The request without an unlock secret: Home's state card, the lost path and the gate in
  // front of a locked cell's export and deletion. Dates arrive formatted from server fields.
  waitTitle: "Request without an unlock secret",
  waitNotice: {
    waiting: (operation: string, until: string) =>
      `A request to ${operation} your locked Evermatter without an unlock secret waits until ${until}. Any unlock cancels it.`,
    matured: (operation: string, until: string) =>
      `A request to ${operation} your locked Evermatter without an unlock secret can run until ${until}. Any unlock still cancels it.`,
  } satisfies Record<TenantLockWait["state"], (operation: string, until: string) => string>,
  seeRequest: "See the request",
  waitOperation: {
    export: "Export the vault",
    delete: "Delete the account",
    rekey: "Re-key the vault",
  } satisfies Record<TenantLockWaitOperation, string>,
  waitState: {
    waiting: "Waiting",
    matured: "Can run now",
  } satisfies Record<TenantLockWait["state"], string>,
  waitUseFrom: {
    export: "Export, on this page",
    delete: "The page a deletion email opens",
    rekey: null,
  } satisfies Record<TenantLockWaitOperation, string | null>,
  factRequest: "Request",
  factState: "State",
  factAsked: "Asked",
  factRunsFrom: "Can run from",
  factCloses: "Closes",
  factUseFrom: "Use it from",
  factCancelledBy: "Cancelled by",
  cancelledByValue: "Any unlock of this vault",
  factCellLocks: "If the cell locks before it runs",
  cellLocksValue: "The request ends and the vault is lost",
  factNeeds: "Asks for",
  needsValue: "A fresh email code, plus your passkey or authenticator app if you have one",
  factNoFactor: "Sign-in factor lost, no code",
  // Only "I lost every unlock method" opens this card, so this owner holds no recovery code either.
  // Starting a request needs a passkey or app check, and a sign-in reset cannot finish while the
  // lock is on, so this owner has no way back; only a second passkey or an app set up earlier helps.
  noFactorValue: "The request can’t start and the vault is lost",
  waitLengthUnknown: "Unknown: the wait setting can’t be read",
  cancelWait: "Cancel the request",
  cancellingWait: "Cancelling…",
  cancelTitle: "Unlock to cancel the request",
  waitCancelled: "Request cancelled.",
  nothingWaiting: "Nothing was waiting. Check your notices for what ran.",
  cancelFailed: "The request wasn’t cancelled. Try again.",
  lostAll: "I lost every unlock method",
  startWait: "Start the request",
  startingWait: "Starting…",
  waitStarted: "Request started",
  waitLive: "A request is already waiting. Cancel it before starting another.",
  waitNotNeeded: "The lock is off, so no request is needed.",
  unlockRequired: "Unlock the vault, or use a request that has finished waiting.",
  appCodeRefused: "That app code didn’t work. Wait for the next code and try again.",
  tooManyTries: "Too many tries. Wait a while, then try again.",
  lockUnreadable: "The tenant lock can’t be read right now. Try again.",
  gateTitle: {
    export: "Unlock to export",
    delete: "Unlock to delete",
  } satisfies Record<HomeWaitOperation, string>,
  gateAction: {
    export: "Start the export",
    delete: "Permanently delete my Evermatter",
  } satisfies Record<HomeWaitOperation, string>,
  useWaited: "Use the request that waited",
  waitedCloses: (closes: string) => `Closes ${closes}`,
};

export function refusalCopy(code: string | null): string | null {
  switch (code) {
    case "TENANT_LOCK_LAST_UNLOCK_METHOD":
      return lockCopy.removeLastUnlock;
    case "TENANT_LOCK_LAST_RECOVERY_WRAP":
      return lockCopy.removeRecovery;
    case "TENANT_LOCK_NOT_READY":
      return lockCopy.notReady;
    case "CEREMONY_PROOF_REFUSED":
      return lockCopy.proofRefused;
    case "AUTHENTICATOR_PAIR_REQUIRED":
      return lockCopy.authenticatorPairRequired;
    case "RATE_LIMITED":
      return lockCopy.tooManyTries;
    case "EXOMEM_SESSION_INVALID":
      return lockCopy.sessionInvalid;
    case "TENANT_LOCK_WAIT_LIVE":
      return lockCopy.waitLive;
    case "TENANT_LOCK_WAIT_NOT_NEEDED":
      return lockCopy.waitNotNeeded;
    case "TENANT_LOCK_UNLOCK_REQUIRED":
      return lockCopy.unlockRequired;
    default:
      return null;
  }
}
