import { expect, test, type BrowserContext, type Cookie, type Page } from "@playwright/test";
import { codeCopy, failureCopy, sentCopy, startCopy } from "../../src/app/exomem/_journey/copy";
import { exemptFromBotCheck } from "./bot-check";
import { inboxSettings, waitForCode } from "./inbox";

// Sign-in at the live site, as a person does it: ask for a code, read it from the email, type it.
// One run sends one email and spends two refused tries, far inside the address's limits.

test("an old sign-in link shows that links no longer work", async ({ page }) => {
  // Sign-in emails sent before the move to codes carried a token in the link's fragment.
  await page.goto("/sign-in/#an-old-sign-in-link-token");
  await expect(page.getByText(failureCopy.linkRetired)).toBeVisible();
  await expect(page.getByLabel(startCopy.emailLabel)).toBeVisible();
  await expect(page).not.toHaveURL(/#/);
});

test("the start form loads the real bot check for everyone else", async ({ page }) => {
  // The coded sign-in below skips the bot check; this keeps the check itself under the daily proof.
  // It renders the real widget and submits nothing.
  await page.goto("/sign-in/");
  // Cloudflare's script defines window.turnstile; nothing in this test stubs it.
  await expect
    .poll(() =>
      page.evaluate(() => typeof (window as { turnstile?: { render?: unknown } }).turnstile?.render)
    )
    .toBe("function");
  await page.getByLabel(startCopy.emailLabel).fill("someone@example.com");
  // The widget's frame sits in a closed shadow root, so the page's frames are the place to look.
  await expect
    .poll(
      () =>
        page.frames().some((frame) => frame.url().startsWith("https://challenges.cloudflare.com/")),
      {
        timeout: 30_000,
      }
    )
    .toBe(true);
});

test.describe.serial("sign-in with an emailed code", () => {
  let context: BrowserContext;
  let page: Page;
  let code: string;
  /** The browser's cookies just before the right code was typed: the window that asked. */
  let askingWindow: Cookie[];

  test.beforeAll(async ({ browser }) => {
    const { address } = inboxSettings();
    context = await browser.newContext();
    page = await context.newPage();
    const baseURL = test.info().project.use.baseURL;
    if (!baseURL) throw new Error("The proof's Playwright config sets no baseURL.");
    await exemptFromBotCheck(page, baseURL);
    // A second of slack for the clocks of the inbox and this runner.
    const since = new Date(Date.now() - 1_000);
    await page.goto("/sign-in/");
    await page.getByLabel(startCopy.emailLabel).fill(address);
    await page.getByRole("button", { name: startCopy.web.primary }).click();
    await expect(
      page.getByRole("heading", { name: sentCopy.title }),
      "The start form sent nothing: check the site's sign-in proof settings and this run's secret."
    ).toBeVisible({ timeout: 30_000 });
    code = await waitForCode(since);
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("a wrong code is refused", async () => {
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, "0");
    await page.getByLabel(codeCopy.label).fill(wrong);
    await expect(page.getByLabel(codeCopy.label)).toHaveAccessibleDescription(codeCopy.wrong);
  });

  test("the right code signs in and reaches Home", async () => {
    askingWindow = await context.cookies();
    await page.getByLabel(codeCopy.label).fill(code);
    await expect(page).toHaveURL(/\/home$/, { timeout: 30_000 });
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  });

  test("a code that signed in once is refused", async ({ browser, baseURL }) => {
    // The same window, back as it was before the code was typed: same challenge, no session.
    const replay = await browser.newContext();
    try {
      await replay.addCookies(askingWindow);
      // The route takes only a same-origin JSON request, as the page's own form sends it.
      const response = await replay.request.post(
        new URL("/api/exomem/access/magic-link/code", baseURL).toString(),
        { data: { code }, headers: { origin: new URL(baseURL!).origin } }
      );
      expect(response.status()).toBe(401);
      expect(await response.json()).toMatchObject({ status: "code_refused" });
    } finally {
      await replay.close();
    }
  });
});
