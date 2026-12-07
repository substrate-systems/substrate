/**
 * The sign-in reset's six emails (add-sign-in-reset decision 2): the start warning, the
 * reminder a day before due, the due notice, and the cancelled, expired and finished notices.
 * Each waiting email names the cancel page's address as text — never a link. Plain, short, in
 * the sign-in copy's voice; the account email advice rides every owner-proved cancellation.
 */

import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import { renderExomemEmail, type ExomemEmailScheme, type RenderedExomemEmail } from "./exomem-email";
import { emailDateTime, type EmailTimeZone } from "./exomem-email-time";

type ResetEmailBase = {
  timeZone: EmailTimeZone;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
};

/**
 * How a waiting email tells the owner to stop a reset: signing in on Home with a passkey that
 * signs in on its own cancels it outright; the cancel page's address appears as text the owner
 * types into the browser — never a clickable link, so a lookalike "cancel your reset" email
 * cannot ride on this one.
 */
function cancelAdvice(cancelPage: string): string {
  return (
    "If this wasn’t you, someone who can read your email asked for it. To stop the reset, sign in on Home with a passkey that signs in on its own — " +
    `or type ${cancelPage} into your browser yourself and cancel it there with two consecutive codes of the authenticator app or a recovery code — and change your account email.`
  );
}

/** The start warning: the cancel page's address as text, which every waiting email carries. */
export function renderExomemSignInResetStartedEmail(
  input: ResetEmailBase & { requestedAt: Date; dueAt: Date; cancelUrl: string }
): RenderedExomemEmail {
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "A sign-in reset was requested for your Evermatter",
    preheader: `It can finish after ${emailDateTime(input.dueAt, input.timeZone)} unless you cancel it.`,
    band: "live",
    headline: "A sign-in reset was requested",
    body: [
      `On ${emailDateTime(input.requestedAt, input.timeZone)} someone asked to reset how your Evermatter signs in. If it finishes, every passkey, your authenticator app and every code are removed, and every app disconnects.`,
      `Nothing changes before ${emailDateTime(input.dueAt, input.timeZone)}. Until then, signing in with a passkey that signs in on its own cancels it outright.`,
      cancelAdvice(input.cancelUrl),
    ],
    smallPrint: "We send this for every sign-in reset. The cancel page's address is shown as text — type it into your browser yourself; a proof there cancels the reset and never signs anyone in.",
  });
}

/** A day before the reset is due: the same warning and the same typed cancel address. */
export function renderExomemSignInResetReminderEmail(
  input: ResetEmailBase & { dueAt: Date; cancelUrl: string }
): RenderedExomemEmail {
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "Your sign-in reset can finish from tomorrow",
    preheader: `From ${emailDateTime(input.dueAt, input.timeZone)} the reset can be finished.`,
    band: "live",
    headline: "The reset is almost due",
    body: [
      `From ${emailDateTime(input.dueAt, input.timeZone)} the sign-in reset on your Evermatter can be finished. If it finishes, every passkey, your authenticator app and every code are removed, and every app disconnects.`,
      cancelAdvice(input.cancelUrl),
    ],
    smallPrint: "We send this once, a day before the reset is due. The cancel page's address is shown as text — type it into your browser yourself; a proof there cancels the reset and never signs anyone in.",
  });
}

/** The due notice: the finish window is open for the next 168 hours. */
export function renderExomemSignInResetDueEmail(
  input: ResetEmailBase & { closesAt: Date; cancelUrl: string }
): RenderedExomemEmail {
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "Your sign-in reset can now be finished",
    preheader: `Until ${emailDateTime(input.closesAt, input.timeZone)} the reset can be finished.`,
    band: "live",
    headline: "The reset can be finished now",
    body: [
      `The sign-in reset on your Evermatter is due. Until ${emailDateTime(input.closesAt, input.timeZone)}, whoever asked for it can finish it after a fresh emailed code — which removes every passkey, your authenticator app and every code, and disconnects every app.`,
      cancelAdvice(input.cancelUrl),
    ],
    smallPrint: "We send this once, when the reset becomes due. The cancel page's address is shown as text — type it into your browser yourself; a proof there cancels the reset and never signs anyone in.",
  });
}

/**
 * The end notice of a cancellation. `ownerProved` tells the mailbox cancel apart from the proof
 * cancels: only the proofs warn that someone holds the owner's email. A `recovery` cancel means
 * the codes themselves were spent, so the "work as before" line stays out for it.
 */
export function renderExomemSignInResetCancelledEmail(
  input: ResetEmailBase & { ownerProved: boolean; requestedAt: Date; recoveryCancelled: boolean; blockedUntil?: Date }
): RenderedExomemEmail {
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "Your sign-in reset was cancelled",
    preheader: "The reset is off; nothing about your sign-in changed.",
    band: "live",
    headline: "The reset was cancelled",
    body: [
      `The sign-in reset requested on ${emailDateTime(input.requestedAt, input.timeZone)} was cancelled.` +
        (input.recoveryCancelled
          ? " It ended during your recovery, which had already replaced how you sign in."
          : " Your passkeys, authenticator app and codes work as before."),
      ...(input.ownerProved
        ? [
            `If you didn’t ask for this reset, someone who can read your email did — change your account email. A new reset cannot start before ${emailDateTime(input.blockedUntil!, input.timeZone)} — sooner only if the account email changes or an owner allows it on Home; securing the mailbox alone does not lift it.`,
          ]
        : []),
    ],
    smallPrint: "We send this when a sign-in reset is cancelled.",
  });
}

/** The finish window closed unfinished: the reset expired, which counts as a cancellation. */
export function renderExomemSignInResetExpiredEmail(
  input: ResetEmailBase & { requestedAt: Date }
): RenderedExomemEmail {
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "Your sign-in reset expired",
    preheader: "The reset was never finished; nothing about your sign-in changed.",
    band: "live",
    headline: "The reset expired",
    body: [
      `The sign-in reset requested on ${emailDateTime(input.requestedAt, input.timeZone)} was never finished and has expired. Your passkeys, authenticator app and codes work as before.`,
      "If you didn’t ask for this reset, someone who can read your email did — change your account email on Home so they cannot ask again.",
    ],
    smallPrint: "We send this when a sign-in reset expires.",
  });
}

/** The finish notice: everything the finish removed, with the apps to connect again. */
export function renderExomemSignInResetFinishedEmail(
  input: ResetEmailBase & {
    homeUrl: string;
    disconnectedApps: { names: (string | null)[]; more: boolean } | null;
  }
): RenderedExomemEmail {
  const names = input.disconnectedApps?.names.map((name) => name ?? "An app without a name") ?? [];
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "Your Evermatter sign-in was reset",
    preheader: "Every passkey, the authenticator app and every code were removed.",
    band: "live",
    headline: "The reset finished",
    body: [
      "The sign-in reset finished. Every passkey, your authenticator app and every recovery code are removed, every earlier session ended, and every app disconnected.",
      ...(names.length > 0
        ? [`Apps to connect again: ${names.join(", ")}${input.disconnectedApps?.more ? ", and more listed on Home" : ""}.`]
        : []),
      "Sign in on Home and add a passkey or an authenticator app again to finish setting up.",
      "If someone else finished this reset, it cannot be undone — from the finish they can read, export and delete what this Evermatter stores, and connect assistants to it.",
    ],
    action: { label: "Open Home", url: input.homeUrl },
    smallPrint: "We send this when a sign-in reset finishes.",
  });
}
