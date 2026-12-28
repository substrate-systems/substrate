// The one private page that a public page changes into without a new document is sign-in. Analytics
// ends there before an address or a code goes anywhere, and nothing starts it again in that
// document (src/lib/analytics.ts, switchAnalyticsOff). The build of this suite has an analytics key,
// so that there is something to end.

import { expect, test, type Page } from "@playwright/test";
import { codeCopy } from "../src/app/exomem/_journey/copy";

const ADDRESS = "somebody@example.test";
/** The mark that the page leaves among its requests as the address is submitted. */
const SUBMITTED = "submitted";

/** Follows Vercel's script: it asks the page's filter, and sends on each change of the address. */
const VERCEL_SCRIPT = `(() => {
  let filter = (event) => event;
  const view = () => {
    if (filter({ type: "pageview", url: location.href }))
      fetch("/_vercel/insights/view", { method: "POST", keepalive: true });
  };
  window.va = (what, given) => {
    if (what === "beforeSend") filter = given;
  };
  for (const call of window.vaq ?? []) window.va(...call);
  const push = history.pushState;
  history.pushState = function (...entry) {
    push.apply(this, entry);
    view();
  };
  addEventListener("popstate", view);
  view();
})();`;

/** Writes every analytics request down where the next page can still read it, unload included. */
function writeDown(submitted: string) {
  const note = (what: string) =>
    localStorage.setItem("sent", JSON.stringify([...JSON.parse(localStorage.sent ?? "[]"), what]));
  const watch = (address: unknown) => {
    const { pathname } = new URL(
      address instanceof Request ? address.url : String(address),
      location.href
    );
    if (/^\/(ingest|_vercel)\//.test(pathname)) note(pathname);
  };
  const { fetch } = window;
  window.fetch = (input, init) => {
    watch(input);
    return fetch(input, init);
  };
  const { sendBeacon } = navigator;
  navigator.sendBeacon = (address, data) => {
    watch(address);
    return sendBeacon.call(navigator, address, data);
  };
  const { open } = XMLHttpRequest.prototype;
  XMLHttpRequest.prototype.open = function (...given: unknown[]) {
    watch(given[1]);
    return open.apply(this, given as Parameters<typeof open>);
  };
  document.addEventListener("submit", () => note(submitted), { capture: true });
  // Neither service counts a browser that says it is driven.
  Object.defineProperty(Navigator.prototype, "webdriver", { get: () => false });
  Object.defineProperty(Navigator.prototype, "userAgentData", { get: () => undefined });
}

const sent = (page: Page): Promise<string[]> =>
  page.evaluate(() => JSON.parse(localStorage.sent ?? "[]"));

test.beforeEach(async ({ page }) => {
  await page.addInitScript(writeDown, SUBMITTED);
  await page.route("**/ingest/**", (route) => route.fulfill({ json: {} }));
  await page.route("**/_vercel/insights/**", (route) =>
    route.fulfill({ contentType: "text/javascript", body: VERCEL_SCRIPT })
  );
  await page.route("**/api/evermatter/access/start", (route) =>
    route.fulfill({ status: 202, json: { retryAfterSeconds: 60, limitedBy: null } })
  );
  await page.route("**/api/evermatter/access/magic-link/code", (route) =>
    route.fulfill({ status: 401, json: { status: "code_refused" } })
  );
});

/**
 * Opens a public page, and waits until both services have sent something, so that there is something
 * to end. The answer says whether the document is still this one.
 */
async function openMeasured(page: Page, path: string) {
  await page.goto(path);
  await expect
    .poll(async () => (await sent(page)).map((path) => path.split("/")[1]), { timeout: 15_000 })
    .toEqual(expect.arrayContaining(["ingest", "_vercel"]));
  const header = await page.getByRole("banner").elementHandle();
  return () => header!.evaluate((element) => element.isConnected);
}

/** From sign-in back to the landing and on to Terms, all in one document, and then out of it. */
async function goBackAndOn(page: Page, sameDocument: () => Promise<boolean>) {
  await page.goBack();
  // One landing, and not also the one that still goes: the way in may not have ended yet.
  await expect(page.locator("#start")).toHaveCount(1);
  await page.getByRole("contentinfo").getByRole("link", { name: "Terms", exact: true }).click();
  await expect(page).toHaveURL(/\/terms$/);
  expect(await sameDocument(), "one document").toBe(true);
  // Longer than the SDK keeps events before it sends them.
  await page.waitForTimeout(3_500);
  await page.goto("/robots.txt");
}

test("nothing leaves for analytics once an address is on its way from the landing", async ({
  page,
}) => {
  const sameDocument = await openMeasured(page, "/exomem");
  await page.getByRole("link", { name: "Start with your email" }).first().click();
  await page.getByRole("textbox", { name: "Your email" }).fill(ADDRESS);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.getByLabel(codeCopy.label).fill("418290");
  await expect(page.getByText(codeCopy.wrong).first()).toBeVisible();

  await goBackAndOn(page, sameDocument);
  const all = await sent(page);
  expect(all.slice(all.indexOf(SUBMITTED) + 1)).toEqual([]);
});

// Nobody submits anything here, so only the opening of the sign-in page can end analytics. The press
// on the link is in the SDK's queue by then, and must stay there.
test("nothing leaves for analytics once the header has opened the sign-in page", async ({
  page,
}) => {
  const sameDocument = await openMeasured(page, "/exomem");
  await page.getByRole("banner").getByRole("link", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  const before = await sent(page);

  await goBackAndOn(page, sameDocument);
  expect(await sent(page)).toEqual(before);
});

test("a private page sends nothing when it opens directly", async ({ page }) => {
  await page.goto("/exomem/sign-in");
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
  await page.goto("/exomem/home");
  // Home sends a signed-out visitor on to sign-in. Leaving before that would race its navigation.
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
  await page.goto("/robots.txt");
  expect(await sent(page)).toEqual([]);
});

// Analytics that a public page has started would go on in the same document.
test("a private page other than sign-in opens in a new document", async ({ page }) => {
  await openMeasured(page, "/exomem/docs");
  const newDocument = page.waitForRequest(
    (request) =>
      request.isNavigationRequest() && new URL(request.url()).pathname === "/exomem/home",
    { timeout: 10_000 }
  );
  await page.getByRole("main").getByRole("link", { name: "Home", exact: true }).first().click();
  await newDocument;
});
