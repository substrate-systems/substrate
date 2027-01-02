import { expect, test, type BrowserContext, type Cookie, type Page } from "@playwright/test";
import { codeCopy, failureCopy, sentCopy, startCopy } from "../../src/app/exomem/_journey/copy";
import { exemptFromBotCheck } from "./bot-check";
import { inboxSettings, newBrowserEmails, waitForCode, waitForNewBrowserEmail } from "./inbox";

// Sign-in at the live site, as a person does it: ask for a code, read it from the email, type it.
// What each case proves:
// - an old sign-in link: links sent before codes say they no longer work;
// - the real bot check: the start form loads Turnstile and renders its widget for everyone;
// - the server's bot check: a start request without a Turnstile token or the proof secret is
//   refused, so the server still enforces the check (it sends no email);
// - the emailed code: a wrong code is refused, the right code reaches Home, the same code cannot
//   sign in again, and signing out ends the run's session;
// - the email about a new browser: it reaches the address after the sign-in.
// The coded sign-in skips the bot check through the site's proof exemption (bot-check.ts). One run
// sends two emails and spends two refused tries, far inside the address's limits.

/** The site sends the email about a new browser at once only below this number in 24 hours. */
const NEW_BROWSER_EMAILS_A_DAY = 3;
/** A job sends that email, usually within about a minute. A late job is no failure. */
const NEW_BROWSER_EMAIL_MS = 5 * 60_000;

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
  // The script loads once the person begins with the field.
  await page.getByLabel(startCopy.emailLabel).fill("someone@example.com");
  // Cloudflare's script defines window.turnstile; nothing in this test stubs it.
  await expect
    .poll(
      () =>
        page.evaluate(
          () => typeof (window as { turnstile?: { render?: unknown } }).turnstile?.render
        ),
      { timeout: 15_000 }
    )
    .toBe("function");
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

test("the server refuses a start request without the bot check's token", async ({
  request,
  baseURL,
}) => {
  // The test address, as the coded sign-in below uses it, but without a Turnstile token or the
  // proof secret: the server answers before it reads the address, so no email is sent.
  const { address } = inboxSettings();
  const response = await request.post(new URL("/api/evermatter/access/start", baseURL).toString(), {
    data: { email: address },
    headers: { origin: new URL(baseURL!).origin },
  });
  expect(response.status()).toBe(400);
  expect(await response.json()).toEqual({ success: false, error: "challenge_failed" });
});

test.describe.serial("sign-in with an emailed code", () => {
  let context: BrowserContext;
  let page: Page;
  let code: string;
  /** The browser's cookies just before the right code was typed: the window that asked. */
  let askingWindow: Cookie[];
  /** The origin of the page that signed in, which the browser's cookies belong to. */
  let signInOrigin: string;
  /** Just before the right code was typed. */
  let signedInAt: Date;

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
      page.getByText(sentCopy.sentTo, { exact: true }),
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
    signInOrigin = new URL(page.url()).origin;
    signedInAt = new Date(Date.now() - 1_000);
    await page.getByLabel(codeCopy.label).fill(code);
    await expect(page).toHaveURL(/\/home$/, { timeout: 30_000 });
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  });

  test("a code that signed in once is refused", async ({ browser }) => {
    // The same window, back as it was before the code was typed: same challenge, no session.
    // Named here rather than imported: sessions.ts would load the database and Next.js modules into
    // the proof. A renamed cookie fails this check loudly.
    expect(askingWindow.map((cookie) => cookie.name)).toContain("evermatter_magic_challenge");
    const replay = await browser.newContext();
    try {
      await replay.addCookies(askingWindow);
      const codeUrl = new URL("/api/evermatter/access/magic-link/code", signInOrigin).toString();
      // Without the challenge cookie the route refuses any code, so the refusal below would prove
      // nothing about reuse.
      expect((await replay.cookies(codeUrl)).map((cookie) => cookie.name)).toContain(
        "evermatter_magic_challenge"
      );
      // The route takes only a same-origin JSON request, as the page's own form sends it.
      const response = await replay.request.post(codeUrl, {
        data: { code },
        headers: { origin: signInOrigin },
      });
      // Every refusal (wrong, used, expired or limited) shares this one answer, so this shows the
      // code was refused, not why.
      expect(response.status()).toBe(401);
      expect(await response.json()).toMatchObject({ status: "code_refused" });
    } finally {
      await replay.close();
    }
  });

  test("signing out ends the run's session", async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("dialog", { name: "Signed out" })).toBeVisible();
  });

  // Last, because in a serial group a failure skips the cases after it.
  test("the owner hears of the new browser", async () => {
    test.setTimeout(NEW_BROWSER_EMAIL_MS + 60_000);
    const before = (await newBrowserEmails()).filter((receivedAt) => receivedAt < signedInAt);
    test.skip(
      before.length >= NEW_BROWSER_EMAILS_A_DAY,
      "Earlier runs today used up the limit, so this sign-in's email comes later."
    );
    await waitForNewBrowserEmail(signedInAt, NEW_BROWSER_EMAIL_MS);
  });
});
