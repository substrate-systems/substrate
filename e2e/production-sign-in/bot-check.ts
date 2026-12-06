import type { Page } from "@playwright/test";

// The live start form runs Turnstile, which asks an automated browser for a click. The site
// exempts the configured test addresses from that check when the start request carries the
// proof's secret (src/lib/exomem-hosted/sign-in-proof.ts); every rate limit still applies.

const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js**";
// SIGN_IN_PROOF_HEADER in sign-in-proof.ts, named here because importing it would load the
// database modules into the proof. A renamed header fails the proof loudly at the start form.
const PROOF_HEADER = "x-evermatter-sign-in-proof";

// Answers the page's widget at once with a placeholder token, which the exempt request ignores.
const STUB = `
window.turnstile = (() => {
  const callbacks = new Map();
  let next = 0;
  return {
    render(_element, options) {
      const id = String(++next);
      callbacks.set(id, options.callback);
      return id;
    },
    execute(id) {
      const callback = callbacks.get(id);
      if (callback) setTimeout(() => callback("sign-in-proof"), 0);
    },
    reset() {},
    remove(id) {
      callbacks.delete(id);
    },
  };
})();
`;

export function proofSecret(): string {
  const secret = process.env.SIGN_IN_PROOF_SECRET;
  if (!secret) throw new Error("Set SIGN_IN_PROOF_SECRET to the site's sign-in proof secret.");
  return secret;
}

/**
 * Stubs the widget in this page and adds the secret to the site's start request only: the
 * request's origin and path must both match `baseURL`, the site under proof.
 */
export async function exemptFromBotCheck(page: Page, baseURL: string): Promise<void> {
  const secret = proofSecret();
  const site = new URL(baseURL);
  const startPath = new URL("/api/exomem/access/start", site).pathname;
  await page.route(TURNSTILE_SCRIPT, (route) =>
    route.fulfill({ contentType: "text/javascript", body: STUB })
  );
  await page.route(
    (url) => url.origin === site.origin && url.pathname === startPath,
    (route) => route.continue({ headers: { ...route.request().headers(), [PROOF_HEADER]: secret } })
  );
}
