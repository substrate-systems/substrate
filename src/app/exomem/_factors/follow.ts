import { EXOMEM_SIGN_IN_EVENT_KEY } from "@/lib/exomem-hosted/hosted-browser";
import { isFollowableSignInDestination } from "@/lib/exomem/oauth-redirect";
import { clearCodeStep, clearRefusedSends } from "../_journey/code-step-store";

/**
 * Goes where the server sent this window after a sign-in, and wakes this browser's other
 * Evermatter tabs, as the code step does. False when the destination is not one a sign-in may follow.
 */
export function followSignIn(destination: string): boolean {
  if (!isFollowableSignInDestination(destination)) return false;
  try {
    window.localStorage.setItem(EXOMEM_SIGN_IN_EVENT_KEY, String(Date.now()));
  } catch {
    /* A blocked storage only means the other tabs notice later. */
  }
  clearCodeStep();
  clearRefusedSends();
  window.location.replace(destination);
  return true;
}
