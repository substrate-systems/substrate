/**
 * What the factor screens decide from the security card and the clock, kept apart from the
 * components so each branch can be read and tested on its own. The server stays the authority:
 * these choices only spare the person a refusal (and the authenticator a passkey that is never
 * saved) when the card already shows what the server will ask for.
 */

import type { SecurityCard } from "@/lib/exomem-hosted/security-card";

/** Decision 12: a factor check opens 15 minutes of factor changes in its session. */
export const FACTOR_CHECK_WINDOW_MS = 15 * 60 * 1000;
/** Decision 8: a session's own emailed-code, invitation or recovery sign-in proves the mailbox for 10 minutes. */
export const MAILBOX_PROOF_WINDOW_MS = 10 * 60 * 1000;
/** Decision 3: ten active passkeys per account. */
export const MAX_PASSKEYS = 10;

/** A passkey or a confirmed authenticator app, locked or not: what the account counts as a factor. */
export function hasFactor(card: SecurityCard): boolean {
  return card.passkeys.length > 0 || appCounts(card);
}

function appCounts(card: SecurityCard): boolean {
  return card.authenticatorApp !== null && card.authenticatorApp.state !== "unconfirmed";
}

export type Recommendation = "both" | "app" | "passkey";

/**
 * Home's recommendation (decision 12): what the account lacks, until the owner chooses "Not
 * now". Never in a recovery session, never while the switch is off for an account without a
 * factor, and never when a passkey cannot be added here and the app is already there.
 */
export function recommendationFor(
  card: SecurityCard,
  options: { factorsOn: boolean; passkeysOffered: boolean; dismissed: boolean }
): Recommendation | null {
  if (options.dismissed || card.session !== "owner" || card.pendingEnrolment) return null;
  if (!options.factorsOn && !hasFactor(card)) return null;
  const passkey = card.passkeys.length > 0;
  const app = appCounts(card);
  if (passkey && app) return null;
  if (!passkey && !app) return options.passkeysOffered ? "both" : "app";
  if (!passkey) return options.passkeysOffered ? "passkey" : null;
  return "app";
}

/**
 * What a factor change needs before it runs:
 * - `factor_check`: a passkey or app check, because the account has a factor and the session's
 *   last check is older than 15 minutes (or there was none);
 * - `mailbox`: an emailed check code, because the account has no factor and the session's own
 *   sign-in no longer proves the mailbox;
 * - `none`: the card shows a proof the server should accept. The server may still answer
 *   MAILBOX_PROOF_REQUIRED (a proof the session already used is not on the card); the flow then
 *   asks for the emailed code.
 */
export function proofNeeded(card: SecurityCard, now: number): "factor_check" | "mailbox" | "none" {
  if (hasFactor(card) && !card.pendingEnrolment) {
    const checked = card.factorCheckedAt === null ? null : Date.parse(card.factorCheckedAt);
    return checked !== null && now - checked < FACTOR_CHECK_WINDOW_MS ? "none" : "factor_check";
  }
  const signedInWithMailbox =
    card.session === "recovery" ||
    card.methods.includes("email_code") ||
    card.methods.includes("invitation");
  const at = card.authenticatedAt === null ? null : Date.parse(card.authenticatedAt);
  return signedInWithMailbox && at !== null && now - at < MAILBOX_PROOF_WINDOW_MS
    ? "none"
    : "mailbox";
}

/** A recovery session on an account that keeps a code key enrols only after proving that code (decision 7). */
export function codeProofNeeded(card: SecurityCard): boolean {
  return (
    card.session === "recovery" && card.codeKeys.length > 0 && !card.methods.includes("code_key")
  );
}

/** The first factor of an account without a recovery code key is saved with a new one (decision 6). */
export function recoveryCodeNeeded(card: SecurityCard): boolean {
  return !hasFactor(card) && !card.codeKeys.some((key) => key.kind === "recovery");
}

/**
 * A version for a new code key: above every active key's. A revoked key keeps its version and
 * the card does not list it, so the server can still refuse this one as taken; a code-key change
 * then tries the next version (the code the person saved does not depend on it).
 */
export function nextCodeKeyVersion(card: SecurityCard, after = 0): number {
  return Math.max(after, ...card.codeKeys.map((key) => key.version)) + 1;
}

/** Decision 3: suggest another factor when every passkey is device-only and there is no app. */
export function everyPasskeyOnOneDevice(card: SecurityCard): boolean {
  return (
    card.passkeys.length > 0 &&
    !appCounts(card) &&
    card.passkeys.every((passkey) => !passkey.backedUp)
  );
}

/** Removing this factor leaves the emailed code alone to sign in (spec: "Removing the last factor"). */
export function isLastFactor(card: SecurityCard, removing: "passkey" | "app"): boolean {
  const passkeysLeft = card.passkeys.length - (removing === "passkey" ? 1 : 0);
  const appLeft = removing === "app" ? false : appCounts(card);
  return passkeysLeft <= 0 && !appLeft;
}
