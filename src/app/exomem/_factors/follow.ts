import {
  EXOMEM_SIGN_IN_EVENT_KEY,
  LEGACY_SIGN_IN_EVENT_KEY,
} from "@/lib/exomem-hosted/hosted-browser";
import { cloudDownloadReturnPath } from "@/lib/exomem/cloud-download-return";
import { isFollowableSignInDestination } from "@/lib/exomem/oauth-redirect";
import { clearCodeStep, clearRefusedSends } from "../_journey/code-step-store";

/**
 * The path a sign-in follow goes to: a download path that `cloudDownloadReturnPath`
 * itself admits, when the page carries one — the link a person tapped still serves
 * once they are signed in — otherwise the server's own destination. Null when neither
 * is followable, so a crafted return can never widen where a sign-in goes.
 */
export function signInFollowTarget(
  destination: string,
  returnTo: string | null,
  origin: string
): string | null {
  const download = returnTo === null ? null : cloudDownloadReturnPath(returnTo, origin);
  return download ?? (isFollowableSignInDestination(destination) ? destination : null);
}

/**
 * Goes where the server sent this window after a sign-in — or back to the download
 * link it came from, when `returnTo` carries an admitted one — and wakes this
 * browser's other Evermatter tabs, as the code step does. False when there is no
 * destination a sign-in may follow.
 */
export function followSignIn(destination: string, returnTo: string | null = null): boolean {
  const target = signInFollowTarget(destination, returnTo, window.location.origin);
  if (target === null) return false;
  try {
    window.localStorage.setItem(EXOMEM_SIGN_IN_EVENT_KEY, String(Date.now()));
    // A sign-in completes the flow the legacy "verifier" key announced, so a sign-in
    // removes it from the browser.
    window.localStorage.removeItem(LEGACY_SIGN_IN_EVENT_KEY);
  } catch {
    /* A blocked storage only means the other tabs notice later. */
  }
  clearCodeStep();
  clearRefusedSends();
  window.location.replace(target);
  return true;
}
