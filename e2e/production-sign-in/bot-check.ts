import type { Page } from "@playwright/test";

// The live start form runs Turnstile, which asks an automated browser for a click. The site
// exempts the configured test addresses from that check when the start request carries the
// proof's secret (src/lib/exomem-hosted/sign-in-proof.ts); every rate limit still applies.

const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js**";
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

/** Stubs the widget in this page and adds the secret to the start request only. */
export async function exemptFromBotCheck(page: Page): Promise<void> {
  const secret = proofSecret();
  await page.route(TURNSTILE_SCRIPT, (route) =>
    route.fulfill({ contentType: "text/javascript", body: STUB })
  );
  // Only the site's start route sees the secret; Cloudflare's script is never fetched.
  await page.route(
    (url) => url.pathname === "/api/exomem/access/start",
    (route) => route.continue({ headers: { ...route.request().headers(), [PROOF_HEADER]: secret } })
  );
}
