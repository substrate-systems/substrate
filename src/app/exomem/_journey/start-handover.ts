/**
 * The address a person typed on the landing page, on its way to the sign-in page of this tab.
 * It travels in sessionStorage and never in a URL, so it reaches no log, no history and no
 * analytics. The sign-in page takes it once and asks for the code with it.
 */
const KEY = "evermatter-start-address";
/**
 * An address left behind by a page that never opened must not send an email much later. It stays
 * in this tab's storage until the sign-in page opens or the tab closes.
 */
const LIFE_MS = 2 * 60_000;

export function handOverAddress(email: string): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify({ email, at: Date.now() }));
  } catch {
    /* A browser that keeps no storage: the sign-in page asks for the address itself. */
  }
}

/** Takes the address that was handed over a moment ago, or null. It is gone afterwards. */
export function takeHandedOverAddress(): string | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    window.sessionStorage.removeItem(KEY);
    const value = JSON.parse(raw ?? "null") as {
      email?: unknown;
      at?: unknown;
    } | null;
    if (!value || typeof value.email !== "string" || typeof value.at !== "number") return null;
    const age = Date.now() - value.at;
    return age >= 0 && age < LIFE_MS ? value.email : null;
  } catch {
    return null;
  }
}
