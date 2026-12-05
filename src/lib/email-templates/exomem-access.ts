/**
 * The Exomem access emails, on the one template (exomem-email.ts): sign-in
 * (01), start (01w), invitation (02), invitation waiting, waitlist, still on the
 * waitlist, place opened, the unpaid-hold reminder (18) and the deletion
 * confirmation. Copy is verbatim from the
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
  emailDateTime,
  emailDuration,
  emailShortDateTime,
  type EmailTimeZone,
} from "./exomem-email-time";

export type RenderedExomemAccessEmail = RenderedExomemEmail;

/** "until 09:20 (15 minutes)": the link's end and what is left of it. */
function linkLimit(expiresAt: Date, now: Date, until: string): string {
  const left = emailDuration(now, expiresAt);
  return left ? `${until} (${left})` : until;
}

/**
 * Email 01: a sign-in code and link for the owner of an Exomem. The code comes first: a person in
 * an app's own browser window cannot open the link there, so they type the code in that window.
 */
export function renderExomemMagicLinkEmail(input: {
  accessUrl: string;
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
    // The code leads the subject, so a notification shows it and the clients' own code detection finds it.
    subject: `${input.signInCode} is your Evermatter code`,
    preheader: left
      ? `Sign in to Evermatter. The code and link work once, for ${left}.`
      : "Sign in to Evermatter. The code and link work once.",
    band: "arrive",
    headline: "Sign in to Evermatter",
    code: { label: "Your sign-in code", value: input.signInCode },
    body: [
      "Type it in the window where you started signing in, or open the link below. Never share this code.",
    ],
    action: { label: "Sign in to Evermatter", url: input.accessUrl },
    smallPrint: `The code and the link work once, until ${linkLimit(input.expiresAt, now, emailClock(input.expiresAt, input.timeZone))}. The link opens in any browser and may ask you to confirm your email. If you didn’t ask for this, ignore it.`,
  });
}

/**
 * Email 01w: a start link from "Start with your email". The board's inbox
 * shows a 15-minute link; a start link lasts 48 hours (owner decision 8), so
 * its end carries a date.
 */
export function renderExomemWelcomeEmail(input: {
  accessUrl: string;
  /** The six-digit code that continues the window that asked for this email, when it has one. */
  signInCode?: string | null;
  expiresAt: Date;
  now?: Date;
  timeZone?: string | null;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemAccessEmail {
  const now = input.now ?? new Date();
  const left = emailDuration(now, input.expiresAt);
  const limit = linkLimit(input.expiresAt, now, emailDateTime(input.expiresAt, input.timeZone));
  const next = "Next: choose your plan, then add Evermatter to your assistant.";
  if (input.signInCode) {
    return renderExomemEmail({
      base: input.scheme ?? null,
      themeChoice: input.themeChoice,
      subject: "Start your Evermatter",
      preheader: left
        ? `Your code and link work once, for ${left}.`
        : "Your code and link work once.",
      band: "arrive",
      headline: `Your sign-in code is ${input.signInCode}`,
      body: [
        "Type it in the window where you asked to start, or tap the link below. Never share this code.",
        next,
      ],
      action: { label: "Start Evermatter", url: input.accessUrl },
      smallPrint: `The code and the link work once, until ${limit}. If you didn’t ask for it, ignore this email.`,
    });
  }
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "Start your Evermatter",
    preheader: left ? `Your link works once, for ${left}.` : "Your link works once.",
    band: "arrive",
    headline: "Let’s start your Evermatter.",
    body: [`One tap and you’re in. ${next}`],
    action: { label: "Start Evermatter", url: input.accessUrl },
    smallPrint: `The link works once, until ${limit}. If you didn’t ask for it, ignore this email.`,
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
 * A person with no account asked to start while an invitation to their
 * address is open. The request gave the invitation a new link, which this
 * email carries; any link sent earlier no longer works, and the small print
 * says so. All three invitation subjects name Exomem, so that is what the
 * reader searches for.
 */
export function renderExomemInvitationWaitingEmail(input: {
  accessUrl: string;
  /** The six-digit code that continues the window that asked for this email, when it has one. */
  signInCode?: string | null;
  expiresAt: Date;
  timeZone?: string | null;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemAccessEmail {
  const until = emailDate(input.expiresAt, input.timeZone);
  if (input.signInCode) {
    return renderExomemEmail({
      base: input.scheme ?? null,
      themeChoice: input.themeChoice,
      subject: "Your Evermatter invitation is waiting",
      preheader: `Your invitation stays open until ${until}.`,
      band: "arrive",
      headline: `Your sign-in code is ${input.signInCode}`,
      body: [
        `Type it in the window where you asked to start, or open the invitation below. The invitation stays open until ${until}. Never share this code.`,
      ],
      action: { label: "Open invitation", url: input.accessUrl },
      smallPrint:
        "This code and link replace any earlier ones we sent you. If you didn’t ask for this, ignore this email.",
    });
  }
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: "Your Evermatter invitation is waiting",
    preheader: `Your invitation stays open until ${until}.`,
    band: "arrive",
    headline: "Your invitation is waiting",
    body: [`Open it to start your Evermatter. The invitation stays open until ${until}.`],
    action: { label: "Open invitation", url: input.accessUrl },
    smallPrint:
      "This link replaces any earlier invitation link we sent you. If you didn’t ask for this, ignore this email.",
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
