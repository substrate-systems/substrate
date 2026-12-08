import {
  EXOMEM_SIGN_IN_EVENT_KEY,
  LEGACY_SIGN_IN_EVENT_KEY,
} from "@/lib/exomem-hosted/hosted-browser";
import { cloudDownloadReturnPath } from "@/lib/exomem/cloud-download-return";
import { isFollowableSignInDestination } from "@/lib/exomem/oauth-redirect";
import { clearCodeStep, clearRefusedSends } from "../_journey/code-step-store";
import { clearSignInReturn } from "../_journey/sign-in-return-store";

/**
 * The path a sign-in follow goes to: the server's destination keeps its own check, and
 * only when it passes does a `return` the page carried replace it — the download link a
 * person tapped still serves once they are signed in. Null when the destination itself
 * is not followable, so a failed sign-in and a crafted return can never send the
 * browser anywhere.
 */
export function signInFollowTarget(destination: string, returnTo: string | null): string | null {
  if (!isFollowableSignInDestination(destination)) return null;
  const download = returnTo === null ? null : cloudDownloadReturnPath(returnTo);
  return download ?? destination;
}

/**
 * Goes where the server sent this window after a sign-in — or back to the download
 * link it came from, when `returnTo` carries an admitted one — and wakes this
 * browser's other Evermatter tabs, as the code step does. False when there is no
 * destination a sign-in may follow.
 */
export function followSignIn(destination: string, returnTo: string | null = null): boolean {
  const target = signInFollowTarget(destination, returnTo);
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
  // The stored return — kept off the URL so the challenge script cannot read it — is
  // consumed by the follow that uses it.
  clearSignInReturn();
  window.location.replace(target);
  return true;
}
