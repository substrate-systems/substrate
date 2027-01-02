import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";

/**
 * What a sign-in page may offer, read on the server for its client:
 * - `signIn`: the email step's passkey autofill and "Sign in with a passkey" (the switch is on and
 *   the page serves under the relying party). While the switch names single accounts, only
 *   `onTrial` (the page's address says `passkey=trial`) shows it: the email step knows no account,
 *   and nobody else is offered a passkey;
 * - `here`: a passkey ceremony can run on this origin at all. The second step serves accounts
 *   that already hold a passkey whatever the switch says, and says so when it cannot run here.
 */
export type PasskeyAvailability = { signIn: boolean; here: boolean };

export function passkeyAvailability(onTrial = false): PasskeyAvailability {
  try {
    const settings = signInFactorSettings();
    return {
      signIn:
        (settings.factorsOn || (onTrial && settings.passkeySignIn)) && settings.passkeysOffered,
      here: settings.passkeysOffered,
    };
  } catch {
    // A malformed setting offers no passkey here; the routes refuse the same way.
    return { signIn: false, here: false };
  }
}
