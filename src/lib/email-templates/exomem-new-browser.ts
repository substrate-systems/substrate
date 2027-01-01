/**
 * The email about a sign-in from a browser that the account has no record of (the OpenSpec change
 * `email-owner-on-new-browser`). It says which browser and when, and what to do if it was somebody
 * else. Each step closes the way back that would undo the next one, so their order matters.
 */

import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import {
  renderExomemEmail,
  type ExomemEmailScheme,
  type RenderedExomemEmail,
} from "./exomem-email";
import { emailDateTimeWithOffset, type EmailTimeZone } from "./exomem-email-time";

/** The daily sign-in proof knows the email by this subject. */
export const NEW_BROWSER_SUBJECT = "New sign-in to your Evermatter";

export function renderExomemNewBrowserEmail(input: {
  /** "Chrome on Windows" (`browserName`), or null for a browser without a name that we know. */
  browser: string | null;
  at: Date;
  /** The one email that waited for the limit: other new browsers may have signed in meanwhile. */
  further: boolean;
  /**
   * The account holds a passkey or an authenticator app, and so a recovery code. A stranger may have
   * added or replaced them.
   */
  hasFactor: boolean;
  homeUrl: string;
  timeZone: EmailTimeZone;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemEmail {
  const signedIn = `${input.browser ?? "A browser we could not name"} signed in to your Evermatter on ${emailDateTimeWithOffset(input.at, input.timeZone)}.`;
  const more = input.further ? " More browsers may have signed in since then." : "";
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: NEW_BROWSER_SUBJECT,
    preheader: signedIn,
    band: "live",
    headline: NEW_BROWSER_SUBJECT,
    body: [
      `${signedIn} We don’t recognise this browser.${more}`,
      // The further email speaks for sign-ins that it does not name, so "this" would be wrong there.
      ...(input.further
        ? ["If all of these were you, you don’t need to do anything.", "If not:"]
        : ["If this was you, you don’t need to do anything.", "If it wasn’t you:"]),
      "1. Change the password of this mailbox, because our sign-in codes come here.",
      input.hasFactor
        ? "2. Open Home and sign in. In Settings, remove every passkey and authenticator app that you don’t know, replace your recovery code, then choose “Sign out everywhere”."
        : "2. Open Home and sign in. In Settings, choose “Sign out everywhere”.",
      "3. Sign in again. Under Apps, disconnect every app, then connect yours again. A stranger’s app can look the same as yours.",
      "Or reply to this email.",
    ],
    action: { label: "Open Home", url: input.homeUrl },
    smallPrint:
      "We send this when we don’t recognise a browser. That also happens after you clear cookies or use Sign out everywhere.",
  });
}
