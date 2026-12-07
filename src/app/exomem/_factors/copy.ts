// The words of the sign-in factor screens: the passkey sign-in and the second step on the
// journey pages, and Home's sign-in section, its dialogs and its recovery view. The quoted
// labels come from the OpenSpec change `add-sign-in-passkeys` (specs/exomem-home and
// specs/exomem-hosted-access) and its design decisions 11 and 12. Names, dates and counts arrive
// as arguments: callers compute them from data at render time.

/** The email step's passkey sign-in. */
export const passkeySignInCopy = {
  button: "Sign in with a passkey",
  working: "Waiting for your passkey…",
  refused: "That passkey didn’t sign you in. Use your email instead.",
  unknown: "That passkey no longer signs in here. Use another passkey or your email.",
  failed: "Your passkey didn’t answer. Try again, or use your email.",
};

/** The second step after a correct emailed code (decision 2) and its fallbacks (decision 11). */
export const secondStepCopy = {
  title: "Finish signing in",
  ledeEither: "Your email code worked. Now use your passkey or your authenticator app.",
  ledePasskey: "Your email code worked. Now use your passkey.",
  ledeApp: "Your email code worked. Now type the code from your authenticator app.",
  ledeOther: "Your email code worked. One more step to finish.",
  usePasskey: "Use your passkey",
  working: "Waiting for your passkey…",
  appLabel: "Authenticator app code",
  appHint: "6 digits from your authenticator app",
  appWorking: "Checking…",
  appWrong: "That code didn’t work. Wait for a new one and try again.",
  appLocked: "Your authenticator app is locked.",
  /** A miss budget ran out: the answer is to wait, not to start the sign-in again. */
  limited: "Too many tries. Wait a while, then try again.",
  unavailableHere: "Passkeys are unavailable here for now.",
  cantRun: "This window can’t use passkeys.",
  stopped: "Your passkey didn’t finish.",
  refused: "That passkey didn’t work for this account.",
  unknown: "That passkey no longer signs in to this account. Use another one.",
  otherDevice: "Use a passkey on another device",
  otherBrowser: "Or start again in another browser on this device.",
  lost: "Lost your passkey or authenticator app?",
  expired: "This sign-in expired. Enter your email again.",
  startAgain: "Start again",
  failed: "That didn’t finish. Try again.",
  unreadTitle: "That didn’t finish",
  tryAgain: "Try again",
  otherBrowserAlone: "Start again in another browser on this device.",
};

/** Recovery from the second step (decision 7): the last way in, and it removes things. */
export const recoveryCopy = {
  title: "Recover with a recovery code",
  removes: "Removes every passkey, the authenticator app and every app connection.",
  label: "Recovery or contact code",
  hint: "26 letters and digits",
  primary: "Recover",
  working: "Recovering…",
  malformed: "That isn’t a recovery code. Check it and try again.",
  wrong: "That code didn’t work. Check it and try again.",
  none: "This account has no recovery code.",
  /** The challenge route did not name the account, so no code can be checked here. */
  unavailable: "Recovery isn’t available right now. Try again later.",
  back: "Back",
};

/** The seven-day sign-in reset (add-sign-in-reset): the second step's entry and screen. */
export const resetStepCopy = {
  lost: "Lost everything?",
  title: "Reset how you sign in",
  lede: "If nothing you have can sign you in, a reset clears every passkey, the authenticator app and every code after seven days. You can then sign in with an emailed code alone.",
  warn: "We email the account now, again a day before, and when the reset opens. Signing in with anything you still have cancels it.",
  start: "Start the reset",
  starting: "Starting…",
  startedTitle: "Reset started",
  started: (due: string) => `It can finish after ${due}. Check your email — the message has a link that cancels the reset.`,
  waiting: (due: string) => `A reset is already waiting. It can finish after ${due}.`,
  dueTitle: "Finish the reset",
  dueLede: "The reset is open. Finishing clears every passkey, the authenticator app and every code, ends every other sign-in and disconnects every app.",
  finish: "Finish the reset",
  finishing: "Finishing…",
  locked: "This account is locked. Only its own recovery code can help.",
  cooldown: (until: string) => `A reset was cancelled recently. A new one can start after ${until}.`,
  rateLimited: "Too many tries. Wait a while, then try again.",
  cancelled: "The reset is cancelled. Your sign-in works as it did.",
  cancelLink: "Cancel the reset →",
  cancelLinkHint: "on the cancel page with your app code or a recovery code — even a locked app's code works there.",
  back: "Back",
};

/** The emailed link's cancel page (add-sign-in-reset decision 4). */
export const resetCancelCopy = {
  title: "Cancel the sign-in reset",
  reading: "Reading the reset…",
  lede: (requested: string, due: string) =>
    `A reset started ${requested} clears every passkey, the authenticator app and every code after ${due}. If this wasn’t you, cancel it — or if it was, prove something you still have.`,
  cancel: "Cancel the reset",
  cancelling: "Cancelling…",
  cancelLine: "Cancels the reset without proving anything — the email reached you, which is enough. A cancelled reset can’t start again for a while only if a proof cancelled it.",
  proofsTitle: "Or prove it’s you",
  emailTitle: "Cancel a sign-in reset",
  emailLede:
    "A sign-in reset clears every passkey, the authenticator app and every code. To cancel yours, type the account’s email — then prove something you still have.",
  emailLabel: "Account email",
  emailNext: "Continue",
  proofsLede:
    "Cancel the reset by proving something you still have — two authenticator-app codes in a row or a recovery code.",
  appLabel: "Authenticator app code",
  appHint: "6 digits from your authenticator app",
  appNextLabel: "The next code",
  appNextHint: "the code the app shows after the first one",
  appWorking: "Checking…",
  codeLabel: "Recovery or contact code",
  codeHint: "26 letters and digits",
  codePrimary: "Use my code",
  wrong: "That didn’t work. Check it and try again.",
  limited: "Too many tries. Wait a while, then try again.",
  cancelledTitle: "Reset cancelled",
  cancelled: "The reset is cancelled. Your passkey, authenticator app and codes work as they did.",
  endedTitle: "Already over",
  ended: "This reset already ended. Sign in as usual.",
  finishedTitle: "Reset finished",
  finished: "The reset already finished. Sign in with an emailed code and set up a new passkey.",
  signIn: "Sign in",
  failed: "That didn’t finish. Try again.",
  invalidTitle: "That link doesn’t work",
  invalid: "This link is wrong or too old. Open the link from the email again.",
};

/** Home's sign-in reset (add-sign-in-reset decision 2). */
export const resetCardCopy = {
  waiting: (due: string) =>
    `A sign-in reset waits. After ${due} it can finish and clear your passkeys, authenticator app and codes.`,
  cancel: "Cancel the reset",
  cancelling: "Cancelling…",
  cancelled: (ended: string, reason: string) =>
    `A sign-in reset was cancelled on ${ended} ${
      reason === "factor_sign_in"
        ? "when you signed in"
        : reason === "factor_check"
          ? "when a factor checked"
          : reason === "home"
            ? "when you cancelled it here"
            : reason === "app_code"
              ? "with the app on the cancel page"
              : reason === "code_key"
                ? "with a recovery code on the cancel page"
                : reason === "recovery"
                  ? "during your recovery"
                  : "by something you hold"
    }. If that wasn’t you, someone who can reach your email did it — change your account email.`,
  lossWarningReset:
    "If you lose every passkey, the authenticator app and your codes, a reset can clear them after seven days of warning.",
};

/** Home's recommendation (decision 12). */
export const recommendationCopy = {
  mailbox: "Anyone who can open your email can sign in to your Evermatter.",
  appToo: "Add an authenticator app too. It works where a passkey can’t.",
  passkeyToo: "Add a passkey. It signs in without your email.",
  addPasskey: "Add a passkey",
  addApp: "Add an authenticator app",
  notNow: "Not now",
};

/** Home's sign-in section (decision 12). */
export const cardCopy = {
  title: "Sign-in",
  loading: "Checking sign-in…",
  readFailed: "Sign-in settings can’t be read right now.",
  retry: "Try again",
  passkeys: "Passkeys",
  noPasskeys: "None yet",
  passkeyCount: (count: number, max: number) => `${count} of ${max}`,
  synced: "Synced",
  deviceOnly: "This device only",
  afterEmail: "Works after the emailed code",
  added: (day: string) => `Added ${day}`,
  lastUsed: (day: string) => `last used ${day}`,
  notUsed: "not used yet",
  rename: "Rename",
  remove: "Remove",
  addPasskey: "Add a passkey",
  addSecurityKey: "Add a security key",
  passkeysUnavailable: "Passkeys are unavailable here for now.",
  deviceOnlyHint: "Every passkey is on one device. Add another, or an authenticator app.",
  app: "Authenticator app",
  appNone: "Not added",
  appLocked: "Locked after too many wrong codes. Remove it, then add it again.",
  add: "Add",
  // Spoken names for the short row buttons: two rows show "Add" and "Remove".
  addAppName: "Add an authenticator app",
  removeAppName: "Remove the authenticator app",
  addContactName: "Add a contact code",
  removeContactName: "Remove the contact code",
  recoveryCode: "Recovery code",
  contactCode: "Contact code",
  contactNone: "None. Someone you trust can use one to help you back in.",
  codeSaved: (day: string) => `Saved ${day}`,
  replace: "Replace",
  lossWarning:
    "If you lose every passkey, the authenticator app and your codes, you lose this account. We can’t reset it.",
  recovered: "Recovered. Replace the code you used and connect your apps again.",
  recoveredApps: (apps: string[], more: boolean) =>
    `Apps to connect again: ${apps.join(", ")}${more ? " and more" : ""}.`,
  unnamedApp: (day: string) => `an app connected ${day}`,
  replaceCode: "Replace recovery code",
  connectApps: "Connect apps",
};

/** Home's dialogs: checks, codes and the ceremonies. */
export const flowCopy = {
  cancel: "Cancel",
  done: "Done",
  continue: "Continue",
  tryAgain: "Try again",
  failed: "That didn’t finish. Try again.",
  // Confirming a change on an account with a factor (decision 12's check).
  checkTitle: "Confirm it’s you",
  checkLine: (passkey: boolean, app: boolean) =>
    passkey && app
      ? "This change needs your passkey or authenticator app first."
      : passkey
        ? "This change needs your passkey first."
        : app
          ? "This change needs a code from your authenticator app first."
          : "This change needs your passkey, and this window can’t use it. Open Home in another browser.",
  usePasskey: "Use your passkey",
  passkeyWorking: "Waiting for your passkey…",
  appLabel: "Authenticator app code",
  appHint: "6 digits from your authenticator app",
  checking: "Checking…",
  codeWrong: "That code didn’t work. Try the next one.",
  checksSpent: "Too many tries. Sign in again to continue.",
  passkeyStopped: "Your passkey didn’t finish. Try again.",
  passkeyUnknown: "That passkey no longer signs in to this account. Use another one.",
  passkeyUnknownLast: "That passkey no longer signs in to this account.",
  // The mailbox proof on an account without a factor (decision 8).
  emailTitle: "Check your email",
  emailSentTo: (email: string) => `To confirm it’s you, we sent a code to ${email}.`,
  emailSent: "To confirm it’s you, we sent a code to your email.",
  emailSending: "Sending…",
  emailLabel: "Check code",
  emailWrong: "That code didn’t work. Check it, or send a new one.",
  emailResend: "Send a new code",
  emailLimited: "Too many codes sent. Wait a while, then send a new one.",
  // A new recovery or contact code.
  saveTitle: "Save your recovery code",
  contactTitle: "Contact code for someone you trust",
  replaceTitle: "Your new recovery code",
  copy: "Copy",
  copied: "Copied",
  download: "Download",
  saved: "I saved it",
  typeBackTitle: "Type the code you saved",
  typeBackLabel: (kind: "recovery" | "contact") =>
    kind === "recovery" ? "Recovery code" : "Contact code",
  typeBackWrong: "That doesn’t match. Check the code you saved.",
  codeFileName: (kind: "recovery" | "contact") =>
    kind === "recovery" ? "evermatter-recovery-code.txt" : "evermatter-contact-code.txt",
  codeFileText: (kind: "recovery" | "contact", code: string) =>
    `Evermatter ${kind === "recovery" ? "recovery" : "contact"} code\n\n${code}\n`,
  // Passkeys.
  passkeyTitle: "Add a passkey",
  securityKeyTitle: "Add a security key",
  securityKeyWorking: "Tap your security key…",
  duplicate: "This device already holds a passkey for your account.",
  addedTitle: "Passkey added",
  securityKeyAddedTitle: "Security key added",
  nameLabel: "Name",
  saveName: "Save name",
  renameTitle: "Rename passkey",
  removeTitle: (name: string) => `Remove “${name}”?`,
  removeLast: "The emailed code alone will then sign in.",
  removeLine: "It stops signing in at once.",
  removePrimary: "Remove",
  removing: "Removing…",
  // The authenticator app.
  appTitle: "Add an authenticator app",
  appLine: "Scan this with your authenticator app, then type the 6 digits it shows.",
  qrLabel: "QR code for your authenticator app",
  secretLabel: "Or type this key",
  appConfirmLabel: "Code from the app",
  appAdd: "Add app",
  appAddedTitle: "Authenticator app added",
  appExpired: "This setup expired. Start again.",
  removeAppTitle: "Remove the authenticator app?",
  // Code keys.
  replaceCodeTitle: "Replace your recovery code?",
  replaceCodeLine: "The old code stops working at once.",
  removeContactTitle: "Remove the contact code?",
  removeContactLine: "It stops working at once.",
  codeChangeRefused: "This code can’t be changed here.",
};

/** Home with a recovery session (decision 7): only a new factor and sign-out. */
export const recoveryHomeCopy = {
  headline: "Finish recovery",
  line: "Add a passkey or an authenticator app to sign in again.",
  addPasskey: "Add a passkey",
  addSecurityKey: "Add a security key",
  addApp: "Add an authenticator app",
  signOut: "Sign out",
  signingOut: "Signing out…",
  expired: "This recovery expired. Sign in again.",
  signIn: "Sign in",
  codeTitle: "Enter your recovery code",
  codeLabel: "Recovery or contact code",
};
