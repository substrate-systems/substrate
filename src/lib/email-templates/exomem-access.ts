/**
 * The Exomem access emails, on the one template (exomem-email.ts): sign-in
 * (01), start (01w), invitation (02), invitation waiting, waitlist, still on the
 * waitlist, place opened, the unpaid-hold reminder (18) and the deletion
 * confirmation. An email that a browser asked for carries a code for that
 * browser's window, with the time it ends, and no link; an email nobody asked
 * for (an invitation, a place opened) keeps its link, because a code works
 * only in the window that asked. Copy is verbatim from the
 * boards (R12-Lifecycle for 01 and 02, the landing board's inbox for 01w,
 * R28-Emails for 18) and the product owner's approved copy (2026-10-12) for
 * the waitlist and place-opened emails. Every time limit is computed here, at
 * send, in the reader's zone.
 */

import type { ExomemThemeChoice } from "@/lib/exomem/theme";

import {
  renderExomemEmail,
  type ExomemEmailScheme,
  type RenderedExomemEmail,
} from "./exomem-email";
import {
  emailClock,
  emailDate,
  emailDuration,
  emailShortDateTime,
  type EmailTimeZone,
} from "./exomem-email-time";

export type RenderedExomemAccessEmail = RenderedExomemEmail;

/**
 * The subject of every email that carries a sign-in code. The code leads it, so a notification
 * shows the code and the mail apps' own code detection finds it. The production sign-in proof
 * (e2e/production-sign-in) reads codes by this shape.
 */
export function signInCodeSubject(code: string): string {
  return `${code} is your Evermatter code`;
}

/** "until 09:20 (15 minutes)": the link's end and what is left of it. */
function linkLimit(expiresAt: Date, now: Date, until: string): string {
  const left = emailDuration(now, expiresAt);
  return left ? `${until} (${left})` : until;
}

/**
 * Email 01: the sign-in code for the owner of an Exomem, and no link. A link opens in the mail
 * app's own browser, away from the window (often an app's sign-in window) that asked, and a mail
 * scanner can open it first; the code is typed in the window that asked.
 */
export function renderExomemMagicLinkEmail(input: {
  /** The six-digit code that signs in the window that asked for this email. */
  signInCode: string;
  expiresAt: Date;
  now?: Date;
  timeZone?: string | null;
}): RenderedExomemAccessEmail {
  const now = input.now ?? new Date();
  const left = emailDuration(now, input.expiresAt);
  return renderExomemEmail({
    // The reader's mail client decides the scheme, not the page that asked for the email.
    base: null,
    followReader: true,
    subject: signInCodeSubject(input.signInCode),
    preheader: left
      ? `Sign in to Evermatter. The code works once, for ${left}.`
      : "Sign in to Evermatter. The code works once.",
    band: "arrive",
    headline: "Sign in to Evermatter",
    code: { label: "Your sign-in code", value: input.signInCode },
    body: ["Type it in the window where you started signing in. Never share this code."],
    smallPrint: `The code works once, until ${linkLimit(input.expiresAt, now, emailClock(input.expiresAt, input.timeZone))}. If you didn’t ask for this, ignore it.`,
  });
}

/**
 * Email 01w: the start email from "Start with your email": the code for the window that asked,
 * and no link. The code ends with the asking browser's challenge, so the email prints that time.
 */
export function renderExomemWelcomeEmail(input: {
  /** The six-digit code for the window that asked for this email. */
  signInCode: string;
  /** When the code stops working: the end of the asking browser's challenge. */
  codeExpiresAt: Date;
  now?: Date;
  timeZone?: string | null;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemAccessEmail {
  const now = input.now ?? new Date();
  const until = emailClock(input.codeExpiresAt, input.timeZone);
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: signInCodeSubject(input.signInCode),
    preheader: `Start your Evermatter. The code works once, until ${until}.`,
    band: "arrive",
    headline: "Start your Evermatter",
    code: { label: "Your code", value: input.signInCode },
    body: [
      "Type it in the window where you asked to start. Never share this code.",
      "Next: choose your plan, then add Evermatter to your assistant.",
    ],
    smallPrint: `The code works once, until ${linkLimit(input.codeExpiresAt, now, until)}. If you didn’t ask for it, ignore this email.`,
  });
}

/**
 * Email 02: an operator's invitation. The board's body named four
 * assistants; the product never names a fixed number of them, so the first
 * sentence is the positioning line instead. The small print names the
 * invited address when the caller passes it.
 */
export function renderExomemInviteEmail(input: {
  accessUrl: string;
  expiresAt: Date;
  email?: string | null;
  now?: Date;
  timeZone?: string | null;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemAccessEmail {
  const until = emailDate(input.expiresAt, input.timeZone);
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "You’re invited to Evermatter",
    preheader: "One memory for every assistant you use.",
    band: "arrive",
    headline: "Start your Evermatter",
    body: [
      "One memory for every assistant and every session you connect. Everything you keep stays yours, with its source.",
    ],
    action: { label: "Accept invitation", url: input.accessUrl },
    smallPrint: input.email
      ? `This invitation is for ${input.email} and works until ${until}.`
      : `This invitation works until ${until}.`,
  });
}

/**
 * Email 18: a person who accepted but has not paid, two days before their
 * unpaid hold ends. The board's copy names the inviter. A self-serve start, or
 * an operator invitation without a name, has none, and uses the product
 * owner's approved sentence without one.
 */
export function renderExomemHoldReminderEmail(input: {
  setupUrl: string;
  holdEndsAt: Date;
  inviterName: string | null;
  timeZone?: string | null;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemAccessEmail {
  const deadline = emailDate(input.holdEndsAt, input.timeZone);
  const body = input.inviterName
    ? `You accepted ${input.inviterName}’s invitation but haven’t subscribed yet. Finish by ${deadline} and everything is as you left it. After that we release the setup; the invitation stays used.`
    : `You started setting up Evermatter but haven’t subscribed yet. Finish by ${deadline} and everything is as you left it. After that we release the setup.`;
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "Finish setting up your Evermatter",
    preheader: `Finish by ${deadline}.`,
    band: "arrive",
    headline: "Your Evermatter is waiting",
    body: [body],
    action: { label: "Finish setting up", url: input.setupUrl },
    smallPrint: "We send this once. If you’ve changed your mind, ignore it.",
  });
}

/** W1: the approved invitation-only copy from round41. */
export function renderExomemWaitlistEmail(
  input: { scheme?: ExomemEmailScheme | null; themeChoice?: ExomemThemeChoice | null } = {}
): RenderedExomemAccessEmail {
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "You’re on the Evermatter list",
    preheader: "We’ll email you when there’s a place for you.",
    band: "arrive",
    headline: "You’re on the list",
    body: [
      "Evermatter is open by invitation for now. We’ll email you at this address when there’s a place for you. You don’t need to do anything until then.",
    ],
    smallPrint: "If you didn’t ask for this, ignore this email.",
  });
}

/**
 * A waiting person asked to start again. It says they keep their place and
 * gives no queue position: the list moves with every start and promotion.
 */
export function renderExomemWaitlistStillWaitingEmail(
  input: { scheme?: ExomemEmailScheme | null; themeChoice?: ExomemThemeChoice | null } = {}
): RenderedExomemAccessEmail {
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "You’re still on the Evermatter list",
    preheader: "Your place is kept.",
    band: "arrive",
    headline: "You’re still on the list",
    body: [
      "You asked to start Evermatter again. You’re still on the list and keep your place. We’ll email you at this address when there’s a place for you. You don’t need to do anything until then.",
    ],
    smallPrint: "If you didn’t ask for this, ignore this email.",
  });
}

/**
 * A person with no account asked to start while an invitation to their address is open: the code
 * for the window that asked, and no link. The request leaves the invitation's own link alone, so
 * the invitation email sent earlier still works; the small print says so. The code ends with the
 * asking browser's challenge, so the email prints that time.
 */
export function renderExomemInvitationWaitingEmail(input: {
  /** The six-digit code that continues the window that asked for this email. */
  signInCode: string;
  /** When the code stops working: the end of the asking browser's challenge. */
  codeExpiresAt: Date;
  /** When the invitation itself ends. */
  expiresAt: Date;
  now?: Date;
  timeZone?: string | null;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemAccessEmail {
  const now = input.now ?? new Date();
  const until = emailDate(input.expiresAt, input.timeZone);
  const codeUntil = emailClock(input.codeExpiresAt, input.timeZone);
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: signInCodeSubject(input.signInCode),
    preheader: `Your Evermatter invitation stays open until ${until}.`,
    band: "arrive",
    headline: "Your invitation is waiting",
    code: { label: "Your code", value: input.signInCode },
    body: [
      `Type it in the window where you asked to start. The invitation stays open until ${until}. Never share this code.`,
    ],
    smallPrint: `The code works once, until ${linkLimit(input.codeExpiresAt, now, codeUntil)}. The invitation email we sent you before still works. If you didn’t ask for this, ignore this email.`,
  });
}

/**
 * A waiting person's place opened, in the product owner's approved copy
 * (2026-10-12). The copy reads "(your time)"; when the reader's zone is
 * unknown the time is shown in UTC and labelled so.
 */
export function renderExomemPlaceOpenedEmail(input: {
  accessUrl: string;
  expiresAt: Date;
  timeZone?: string | null;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemAccessEmail {
  const zone: EmailTimeZone = input.timeZone;
  const time = emailShortDateTime(input.expiresAt, zone);
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "Your place in Evermatter is ready",
    preheader: zone ? `Start before ${time} to keep it.` : `Start before ${time} UTC to keep it.`,
    band: "arrive",
    headline: "Your place is ready",
    body: ["A place opened up for you. Start your Evermatter, then add it to your assistant."],
    action: { label: "Start Evermatter", url: input.accessUrl },
    smallPrint: `The link works once, until ${time} ${zone ? "(your time)" : "UTC"}. If you don't use it, the place goes to the next person on the list.`,
  });
}

/**
 * The deletion confirmation link. No board draws this email (design.md
 * deviation (t)): the preheader and the last sentence are the Home board's
 * delete dialog, the headline is that dialog's title, and the body says what
 * the deletion removes in the dialog's words.
 */
export function renderExomemDeletionEmail(input: {
  accessUrl: string;
  expiresAt: Date;
  now?: Date;
  timeZone?: string | null;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemAccessEmail {
  const now = input.now ?? new Date();
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "Confirm deletion of your Evermatter",
    preheader: "Nothing is deleted until you open the link.",
    band: "fading",
    headline: "Delete your Evermatter?",
    body: [
      "You asked to delete your Evermatter. This removes your notes, files, backups, exports and encryption keys for good.",
    ],
    action: { label: "Review and confirm deletion", url: input.accessUrl },
    smallPrint: `Works once, until ${linkLimit(input.expiresAt, now, emailClock(input.expiresAt, input.timeZone))}. Ignore it and your Evermatter stays.`,
  });
}
