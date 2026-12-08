import { cloudDownloadReturnPath } from "@/lib/exomem/cloud-download-return";

/**
 * The download this tab returns to after sign-in, kept in sessionStorage so the address
 * bar need not carry it. `return` holds a vault path, and the Turnstile script on the
 * sign-in page reads the URL it is loaded under: the page saves the admitted path here
 * and the widget mount strips the parameter before its script tag is added. A reload
 * then re-admits the stored value instead of losing the return.
 */
const KEY = "evermatter-sign-in-return";

/** The admitted return the page was handed; nothing else is stored. */
export function saveSignInReturn(returnTo: string): void {
  try {
    window.sessionStorage.setItem(KEY, returnTo);
  } catch {
    /* A blocked storage only means a reload forgets the return. */
  }
}

/** The stored return, admitted again — storage can hold anything this tab once wrote. */
export function storedSignInReturn(): string | null {
  try {
    return cloudDownloadReturnPath(window.sessionStorage.getItem(KEY));
  } catch {
    return null;
  }
}

export function clearSignInReturn(): void {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    /* Nothing to clear. */
  }
}
