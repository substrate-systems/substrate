import {
  EXOMEM_SIGN_IN_EVENT_KEY,
  LEGACY_SIGN_IN_EVENT_KEY,
} from "@/lib/exomem-hosted/hosted-browser";
import { cloudDownloadReturnPath } from "@/lib/exomem/cloud-download-return";
import { isFollowableSignInDestination } from "@/lib/exomem/oauth-redirect";
import { clearCodeStep, clearRefusedSends } from "../_journey/code-step-store";

/**
 * The path a sign-in follow goes to, or null when the destination is not followable, so
 * a failed sign-in and a crafted answer can never send the browser anywhere. The server
 * computes the destination — the default, a flow's own, or the download a signed-out
 * person came from (sign-in-return-cookie.ts) — and the page admits exactly those
 * shapes again: a destination the server may name, or the one download route a return
 * may hold.
 */
export function signInFollowTarget(destination: string): string | null {
  if (isFollowableSignInDestination(destination)) return destination;
  return cloudDownloadReturnPath(destination);
}

/**
 * Goes where the server sent this window after a sign-in and wakes this browser's other
 * Evermatter tabs, as the code step does. False when there is no destination a sign-in
 * may follow.
 */
export function followSignIn(destination: string): boolean {
  const target = signInFollowTarget(destination);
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
