import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";

/**
 * What a sign-in page may offer, read on the server for its client:
 * - `signIn`: the email step's passkey autofill and "Sign in with a passkey" (the switch is on and
 *   the page serves under the relying party);
 * - `here`: a passkey ceremony can run on this origin at all. The second step serves accounts
 *   that already hold a passkey whatever the switch says, and says so when it cannot run here.
 */
export type PasskeyAvailability = { signIn: boolean; here: boolean };

export function passkeyAvailability(): PasskeyAvailability {
  try {
    const settings = signInFactorSettings();
    return {
      signIn: settings.factorsOn && settings.passkeysOffered,
      here: settings.passkeysOffered,
    };
  } catch {
    // A malformed setting offers no passkey here; the routes refuse the same way.
    return { signIn: false, here: false };
  }
}
