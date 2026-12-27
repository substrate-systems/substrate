/**
 * The sign-in factor emails (decision 12): one notice per factor change, and the six-digit code of
 * a session's email check (decision 8). Each notice names the change, its time and the factor's
 * name, says what to do if the owner did not make it, and links Home.
 */

import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import { renderExomemEmail, type ExomemEmailScheme, type RenderedExomemEmail } from "./exomem-email";
import { emailClock, emailDateTime, emailDuration, type EmailTimeZone } from "./exomem-email-time";

/** Every change that emails the owner. The copy of each lives in `NOTICE_COPY` below. */
export type SignInFactorNoticeChange =
  | "passkey_added"
  | "passkey_removed"
  | "app_added"
  | "app_removed"
  | "app_locked"
  | "recovered"
  | "code_key_added"
  | "code_key_replaced"
  | "code_key_revoked"
  | "counter_refused";

const NOT_YOU = "If this wasn’t you, sign in on Home now, check your passkeys and authenticator app, and replace your recovery code.";

const NOTICE_COPY: Record<SignInFactorNoticeChange, { subject: string; sentence: (name: string | null) => string; notYou?: string }> = {
  passkey_added: {
    subject: "A passkey was added to your Evermatter",
    sentence: (name) => `A passkey${name ? ` named “${name}”` : ""} can now sign in to your Evermatter.`,
  },
  passkey_removed: {
    subject: "A passkey was removed from your Evermatter",
    sentence: (name) => `The passkey${name ? ` “${name}”` : ""} can no longer sign in to your Evermatter.`,
  },
  app_added: {
    subject: "An authenticator app was added to your Evermatter",
    sentence: () => "Signing in to your Evermatter now also takes a code from your authenticator app.",
  },
  app_removed: {
    subject: "The authenticator app was removed from your Evermatter",
    sentence: () => "Your authenticator app no longer signs in to your Evermatter.",
  },
  app_locked: {
    subject: "Your authenticator app is locked",
    sentence: () => "After too many wrong codes in a row, your authenticator app accepts no code. Sign in with a passkey, then remove the app and add it again, or recover with your recovery code.",
    notYou: "Someone who can read your email may be guessing codes. Sign in with a passkey and check your account.",
  },
  recovered: {
    subject: "Your Evermatter was recovered with a code",
    sentence: () => "A recovery or contact code was used. Every passkey, the authenticator app and every app connection were removed. Add a passkey or an authenticator app on Home to finish.",
    notYou: "If this wasn’t you, someone holds your email and one of your codes. Recover again with your recovery code now.",
  },
  code_key_added: {
    subject: "A code was added to your Evermatter",
    sentence: () => "A new recovery or contact code can now recover your Evermatter.",
  },
  code_key_replaced: {
    subject: "A code of your Evermatter was replaced",
    sentence: () => "A recovery or contact code was replaced. The old code no longer works.",
  },
  code_key_revoked: {
    subject: "A code of your Evermatter was removed",
    sentence: () => "A contact code was removed and no longer recovers your Evermatter.",
  },
  counter_refused: {
    subject: "A passkey sign-in was refused",
    sentence: (name) => `A sign-in with the passkey${name ? ` “${name}”` : ""} was refused because the passkey reported an older use than one we already saw. This can mean the passkey was copied.`,
    notYou: "If you didn’t just try to sign in, remove this passkey on Home and add a new one.",
  },
};

export function isSignInFactorNoticeChange(value: unknown): value is SignInFactorNoticeChange {
  return typeof value === "string" && Object.hasOwn(NOTICE_COPY, value);
}

export function renderExomemSignInFactorNoticeEmail(input: {
  change: SignInFactorNoticeChange;
  factorName: string | null;
  /** The first factor of an account without one: it ended every other session, and whoever added it now controls sign-in. */
  firstFactor: boolean;
  /** For a recovery: the apps it disconnected, and whether there were more than the list names. */
  disconnectedApps?: { names: (string | null)[]; more: boolean } | null;
  occurredAt: Date;
  homeUrl: string;
  timeZone: EmailTimeZone;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemEmail {
  const copy = NOTICE_COPY[input.change];
  const notYou = input.firstFactor
    ? "If this wasn’t you, whoever added it now controls how your Evermatter signs in, and we can’t undo that for you yet."
    : (copy.notYou ?? NOT_YOU);
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: copy.subject,
    preheader: copy.sentence(input.factorName),
    band: "live",
    headline: copy.subject,
    body: [
      copy.sentence(input.factorName),
      ...(input.firstFactor ? ["Other browsers were signed out."] : []),
      ...disconnectedAppsLines(input.disconnectedApps ?? null),
      `When: ${emailDateTime(input.occurredAt, input.timeZone)}.`,
      notYou,
    ],
    action: { label: "Open Home", url: input.homeUrl },
    smallPrint: "We send this for every change to how your Evermatter signs in.",
  });
}

/** The apps a recovery disconnected, each to connect again from the app itself once a factor is added. */
function disconnectedAppsLines(disconnected: { names: (string | null)[]; more: boolean } | null): string[] {
  if (!disconnected || disconnected.names.length === 0) return [];
  const names = disconnected.names.map((name) => name ?? "An app without a name");
  return [
    `Apps to connect again: ${names.join(", ")}${disconnected.more ? ", and more listed on Home" : ""}.`,
  ];
}

/** Decision 8's email check: a six-digit code for the session that asked, valid 15 minutes. */
export function renderExomemSessionEmailCheckEmail(input: {
  code: string;
  expiresAt: Date;
  now: Date;
  timeZone: EmailTimeZone;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemEmail {
  const left = emailDuration(input.now, input.expiresAt);
  const until = emailClock(input.expiresAt, input.timeZone);
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: `${input.code} is your Evermatter check code`,
    preheader: "Confirm a change to how your Evermatter signs in.",
    band: "live",
    headline: "Confirm it’s you",
    code: { label: "Your check code", value: input.code },
    body: ["Type it on Home to confirm the change you started. Never share this code."],
    smallPrint: `The code works once, until ${left ? `${until} (${left})` : until}. If you didn’t ask for this, someone may be signed in as you: sign in on Home and check your account.`,
  });
}
