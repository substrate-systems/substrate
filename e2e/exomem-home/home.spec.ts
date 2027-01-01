// Home's workflows, driven through the real routes against a real database. Each test
// makes its own owner, so the tests share nothing but the server. The cell and Brevo
// answer through the stand-ins in fake-cell.ts and fake-brevo.ts.

import { reviewerCopy, startCopy } from "../../src/app/exomem/_journey/copy";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import {
  digestSecret,
  generateExternalToken,
  signInCodeForTokenDigest,
} from "../../src/lib/exomem-hosted/security";
import {
  HOME_CONNECTED_SERVICES_ANCHOR,
  HOME_INSTRUCTIONS_ANCHOR,
  HOME_TENANT_LOCK_ANCHOR,
  HOME_YOUR_DATA_ANCHOR,
} from "../../src/lib/exomem/home-anchors";
import { THEME_COOKIE_PREFIX } from "../../src/lib/exomem-hosted/renamed-cookies";
import {
  connectApp,
  createDeletionLink,
  createOwner,
  createReviewer,
  goTo,
  grantRevoked,
  issueExportLink,
  markExportReady,
  newestExport,
  type Owner,
  pool,
  setCell,
  signIn,
  tenantStatus,
  cellState,
  emailsTo,
  refuseEmailTo,
  test,
} from "./seed";
import { homeE2eEnvironment } from "./environment";
import { PENDING_TRANSACTION_KEY } from "@/components/PaddleTransactionOpener";

const DAY = 86_400_000;

async function openHome(page: Page, owner: Owner, folder: "" | "/apps" | "/settings" = "") {
  await signIn(page.context(), owner);
  await page.goto(`/exomem/home${folder}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

async function seriousViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  return results.violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map(
      (violation) => `${violation.id}: ${violation.nodes.map((node) => node.target).join(", ")}`
    );
}

function panel(page: Page, title: string) {
  return page.locator("section").filter({ has: page.getByRole("heading", { name: title }) });
}

test("late HTML from the old account cannot replace the new account's first theme", async ({
  page,
  context,
}) => {
  const oldOwner = await createOwner();
  const newOwner = await createOwner();
  await pool.query("UPDATE exomem_tenants SET theme_choice = $2, email_scheme = $2 WHERE id = $1", [
    oldOwner.tenantId,
    "dark",
  ]);
  await pool.query("UPDATE exomem_tenants SET theme_choice = $2, email_scheme = $2 WHERE id = $1", [
    newOwner.tenantId,
    "light",
  ]);
  // A sign-in email for the new owner, requested from this browser: its challenge cookie is
  // this browser's, and the code is derived from the token as the sender derives it.
  const tokenDigestValue = digestSecret(generateExternalToken());
  const challenge = generateExternalToken();
  await pool.query(
    `INSERT INTO exomem_access_tokens (
       purpose, token_digest, browser_challenge_digest, magic_link_generation,
       user_id, tenant_id, expires_at, delivery_state, delivered_at
     ) SELECT 'magic_link', $1, $2, magic_link_generation,
              owner_user_id, id, now() + interval '15 minutes', 'sent', now()
       FROM exomem_tenants WHERE id = $3`,
    [tokenDigestValue, digestSecret(challenge), newOwner.tenantId]
  );
  const code = signInCodeForTokenDigest(
    tokenDigestValue,
    "sign_in",
    Buffer.from(homeE2eEnvironment().serverEnv.EXOMEM_CONTROL_PLANE_KEY, "base64url")
  );
  await page.addInitScript(() => {
    new MutationObserver((_, observer) => {
      if (!document.body) return;
      (window as unknown as { themeAtBody: string | null }).themeAtBody =
        document.documentElement.getAttribute("data-theme");
      observer.disconnect();
    }).observe(document, { childList: true, subtree: true });
  });
  await signIn(context, oldOwner);
  await page.goto("/exomem/privacy");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const authPage = await context.newPage();
  await authPage.goto("/exomem/privacy");
  let releaseOld!: () => void;
  const released = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  let readOld!: () => void;
  let readFailed!: (error: unknown) => void;
  const oldResponseReady = new Promise<void>((resolve, reject) => {
    readOld = resolve;
    readFailed = reject;
  });
  const heldUrl = (url: URL) =>
    url.pathname === "/exomem/privacy" && url.searchParams.get("held-theme") === oldOwner.tenantId;
  await page.route(heldUrl, async (route) => {
    try {
      // Node fetch has no browser cookie jar: only fulfillment delivers these real headers.
      const response = await fetch(route.request().url(), {
        headers: await route.request().allHeaders(),
        redirect: "manual",
      });
      const headers = Object.fromEntries(response.headers);
      headers["set-cookie"] = response.headers.getSetCookie().join("\n");
      delete headers["content-encoding"];
      delete headers["content-length"];
      const body = Buffer.from(await response.arrayBuffer());
      readOld();
      await released;
      await route.fulfill({ status: response.status, headers, body });
    } catch (error) {
      readFailed(error);
      await route.abort();
    }
  });
  const navigation = page.goto(`/exomem/privacy?held-theme=${oldOwner.tenantId}`);
  try {
    await oldResponseReady;
    await context.addCookies([
      {
        name: "evermatter_magic_challenge",
        value: challenge,
        domain: new URL(homeE2eEnvironment().baseUrl).hostname,
        path: "/api/evermatter/access/magic-link",
      },
    ]);
    const redeemed = await authPage.evaluate(
      async (input) => {
        const response = await fetch("/api/evermatter/access/magic-link/code", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        });
        return response.status;
      },
      { code }
    );
    expect(redeemed).toBe(200);
    await authPage.reload();
    await expect(authPage.locator("html")).toHaveAttribute("data-theme", "light");
    const newScope = await authPage.locator("html").getAttribute("data-theme-scope");
    expect(newScope).toBeTruthy();
    releaseOld();
    await navigation;
    await page.unroute(heldUrl);
    expect(
      await page.evaluate(() => (window as unknown as { themeAtBody: string | null }).themeAtBody)
    ).toBe("light");
    await expect(page.locator("html")).toHaveAttribute("data-theme-scope", newScope!);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    const account = await page.evaluate(async () => {
      const response = await fetch("/api/evermatter/account");
      return response.json();
    });
    expect(account.account.email).toBe(newOwner.email);
    const loggedOut = await page.evaluate(async () => {
      const csrf = document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("evermatter_csrf="))!
        .slice("evermatter_csrf=".length);
      const response = await fetch("/api/evermatter/access/logout", {
        method: "POST",
        headers: { "x-evermatter-csrf": csrf },
      });
      return response.status;
    });
    expect(loggedOut).toBe(200);
    expect(
      (await context.cookies()).filter((cookie) =>
        [THEME_COOKIE_PREFIX.name, THEME_COOKIE_PREFIX.legacy].some((prefix) =>
          cookie.name.startsWith(prefix)
        )
      )
    ).toEqual([]);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme-scope", "");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  } finally {
    releaseOld();
    await navigation.catch(() => {});
    await page.unroute(heldUrl);
    await authPage.close();
  }
});

test("Home shows the account's own values and calls only routes a Cloud account has", async ({
  page,
}) => {
  const owner = await createOwner({
    nextBilledAt: new Date(Date.now() + 19 * DAY).toISOString(),
    storage: {
      usedBytes: 1_234_000_000,
      filesystemBytes: 10_000_000_000,
      observedAt: new Date(Date.now() - 3_600_000).toISOString(),
    },
  });
  await connectApp(owner, { platform: "claude" });
  await connectApp(owner, { platform: "openai" });
  await setCell(owner, {
    noteCount: 11402,
    events: [{ client: "claude-code", action: "recalled", items: 4, at: new Date().toISOString() }],
  });
  const routes: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) routes.push(url.pathname);
  });

  await openHome(page, owner);

  await expect(page.getByRole("heading", { name: "Your memory is on" })).toBeVisible();
  await expect(page.getByText("11,402 notes", { exact: false })).toBeVisible();
  await expect(page.getByText(/Claude Code recalled 4 notes · \d+ s ago/)).toBeVisible();
  const nextPayment = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" }).format(
    new Date(Date.now() + 19 * DAY)
  );
  await page.goto("/exomem/home/settings");
  // The test server has no Paddle to preview the amount: the row shows the date alone,
  // with no number and no zero.
  await expect(page.getByText(`next payment ${nextPayment}`, { exact: true })).toBeVisible();
  await expect(page.getByText("1.2 of 10 GB")).toBeVisible();
  // Every route Home called reaches the account through Cloud, never a retired Hosted path.
  expect([...new Set(routes)].sort()).toEqual([
    "/api/evermatter/access/factors",
    "/api/evermatter/account",
    "/api/evermatter/account/email-change",
    "/api/evermatter/account/preferences",
    "/api/evermatter/apps",
    "/api/evermatter/cloud/home/levels",
    "/api/evermatter/cloud/home/live",
    "/api/evermatter/cloud/home/soundiiz",
    "/api/evermatter/cloud/home/source-connection",
    "/api/evermatter/cloud/home/whats-new",
    "/api/evermatter/cloud/imports",
    "/api/evermatter/status",
  ]);

  // Connecting both providers must not hide the packages needed on another device.
  await page.goto("/exomem/home/apps");
  const pane = page.getByRole("dialog");
  const apps = page.getByRole("group", { name: "Your apps" });
  await apps.getByRole("button", { name: /^Claude/ }).click();
  await page.getByRole("button", { name: "Details of the Claude plugin" }).click();
  await expect(pane.getByRole("link", { name: "Download the plugin" })).toHaveAttribute(
    "href",
    "https://github.com/substrate-systems/evermatter/releases/latest/download/evermatter-claude.zip"
  );
  await page.keyboard.press("Escape");
  await apps.getByRole("button", { name: /^ChatGPT/ }).click();
  await page.getByRole("button", { name: "Details of the ChatGPT plugin" }).click();
  await expect(pane.getByRole("link", { name: /^Download the plugin/ })).toHaveAttribute(
    "href",
    "https://github.com/substrate-systems/evermatter/releases/latest/download/evermatter-openai.zip"
  );
  await expect(pane.getByRole("link", { name: "Open the listing" })).toHaveAttribute(
    "href",
    "https://chatgpt.com/plugins/plugin_asdk_app_6abe2a682100819192eac21debffc1d4"
  );
});

test("sign-out keeps its confirmation through the next Home poll and leaves assistants connected", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const owner = await createOwner();
  const app = await connectApp(owner, { platform: "claude" });
  await openHome(page, owner);
  await expect(page.getByRole("heading", { name: "Your memory is on", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "Signed out", exact: true });
  await expect(confirmation).toBeVisible();
  expect((await page.request.get("/api/evermatter/account")).status()).toBe(401);
  expect(await grantRevoked(app)).toBe(false);

  // Allow the real background reads to settle after their 30-second poll deadline.
  await page.waitForTimeout(35_000);
  await expect(confirmation).toBeVisible();
  await expect(page).toHaveURL(/\/exomem\/home$/);
  await confirmation.getByRole("button", { name: "OK", exact: true }).click();
  await expect(page).toHaveURL(/\/exomem$/);
});

for (const answered of [true, false])
  test(`after a sign-out in Settings, Back ${answered ? "from the landing" : "past the open confirmation"} does not bring the owner's data back`, async ({
    page,
  }) => {
    const owner = await createOwner();
    await connectApp(owner, { platform: "claude", name: "Reading companion" });
    const memory = page.getByRole("heading", { name: "Your memory is on", exact: true });
    const ownersData = async () =>
      (await memory.count()) +
      (await page.getByText("Reading companion").count()) +
      (await page.getByText(owner.email).count());
    // A page before Home, so that the second Back has somewhere to go.
    await page.goto("/exomem");
    await openHome(page, owner);
    await expect(memory).toBeVisible();
    // The apps arrive after the page.
    await expect.poll(ownersData).toBeGreaterThan(1);
    await goTo(page, "Settings");
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "Signed out", exact: true });
    await expect(confirmation).toBeVisible();

    if (answered) {
      await confirmation.getByRole("button", { name: "OK", exact: true }).click();
      await expect(page).toHaveURL(/\/exomem$/);
      await page.goBack();
      // Home has no session now. Playwright's Chromium has no page cache, so this proves nothing of it.
      await expect(page).toHaveURL(/\/exomem\/sign-in/);
      expect(await ownersData()).toBe(0);
    } else {
      // Still the same document: the confirmation goes along, in front of the page.
      await page.goBack();
      await expect(page).toHaveURL(/\/exomem\/home$/);
      await expect(confirmation).toBeVisible();
    }
    await page.goBack();
    await expect(page).toHaveURL(/\/exomem$/);
    expect(await ownersData()).toBe(0);
  });

test("the theme's menu opens over every page of Home, to the edge of each row", async ({
  page,
}) => {
  const owner = await createOwner();
  for (const platform of ["claude", "openai"] as const) await connectApp(owner, { platform });
  for (const folder of ["", "/apps", "/settings"] as const) {
    await openHome(page, owner, folder);
    await page.getByRole("button", { name: /^Theme: / }).click();
    const rows = page.getByRole("menuitemradio");
    await expect(rows).toHaveCount(3);
    // The menu comes in with a motion: what lies on top is asked again until it stands.
    await expect
      .poll(() =>
        rows.evaluateAll((all) =>
          all.every((row) => {
            const box = row.getBoundingClientRect();
            return [box.top + 2, box.bottom - 2].every((y) =>
              [box.left + 6, box.right - 6].every((x) =>
                row.contains(document.elementFromPoint(x, y))
              )
            );
          })
        )
      )
      .toBe(true);
    await page.keyboard.press("Escape");
  }
});

test("with Live view on, new activity highlights only its authenticated app for three seconds", async ({
  page,
}) => {
  const owner = await createOwner();
  const first = await connectApp(owner, { platform: "claude", name: "First connection" });
  const second = await connectApp(owner, { platform: "claude", name: "Second connection" });
  await setCell(owner, {
    noteCount: 2,
    events: [
      {
        app_id: first,
        client: "claude-ai",
        action: "recalled",
        items: 2,
        at: new Date(Date.now() - 60_000).toISOString(),
      },
    ],
  });
  await openHome(page, owner, "/settings");
  await page.getByRole("switch", { name: /^Live view/ }).click();
  await page.clock.install();
  await page.goto("/exomem/home");
  await expect(page.getByText(/First connection recalled 2 notes/)).toBeVisible();
  const signOf = (name: RegExp) =>
    page
      .getByRole("region", { name: "Apps" })
      .getByRole("link", { name })
      .locator('[aria-hidden="true"]');
  const firstGlyph = signOf(/^First connection/);
  const secondGlyph = signOf(/^Second connection/);
  const restingBorder = await secondGlyph.evaluate(
    (element) => getComputedStyle(element).borderBottomColor
  );
  await expect(firstGlyph).toHaveCSS("border-bottom-color", restingBorder);
  await setCell(owner, {
    events: [
      {
        app_id: second,
        client: "claude-ai",
        action: "saved",
        items: 1,
        at: new Date().toISOString(),
      },
    ],
  });
  await page.clock.fastForward(30_000);
  await expect(page.getByText(/Second connection saved a note/)).toBeVisible();
  await expect(secondGlyph).not.toHaveCSS("border-bottom-color", restingBorder);
  await expect(secondGlyph).toHaveCSS("color", "rgb(255, 176, 0)");
  await expect(firstGlyph).toHaveCSS("border-bottom-color", restingBorder);
  await page.clock.fastForward(3_001);
  await expect(secondGlyph).toHaveCSS("border-bottom-color", restingBorder);
  await setCell(owner, {
    events: [
      {
        app_id: null,
        client: "claude-ai",
        action: "saved",
        items: 1,
        at: new Date(Date.now() + 1).toISOString(),
      },
    ],
  });
  await page.clock.fastForward(30_000);
  await expect(page.getByText(/Claude saved a note/)).toBeVisible();
  await expect(firstGlyph).toHaveCSS("border-bottom-color", restingBorder);
  await expect(secondGlyph).toHaveCSS("border-bottom-color", restingBorder);
});

test("disconnecting an app revokes its grant, and the app stays gone after a reload", async ({
  page,
}) => {
  const owner = await createOwner();
  const claude = await connectApp(owner, { platform: "claude" });
  const other = await connectApp(owner, { platform: "openai" });
  await openHome(page, owner, "/apps");
  const apps = page.getByRole("group", { name: "Your apps" });
  await apps.getByRole("button", { name: /^Claude/ }).click();
  const shown = page.getByRole("region", { name: "Claude" });

  await shown.getByRole("button", { name: /^Connection/ }).click();
  const pane = page.getByRole("dialog", { name: "Claude" });
  await pane.getByRole("button", { name: "Disconnect Claude", exact: true }).click();
  await expect(pane.getByText("It loses access until you connect it again.")).toBeVisible();
  await pane.getByRole("button", { name: "Disconnect Claude now" }).click();

  await expect(
    shown.getByText("disconnected · to use it again, connect from Claude")
  ).toBeVisible();
  expect(await grantRevoked(claude)).toBe(true);
  expect(await grantRevoked(other)).toBe(false);
  await page.reload();
  await expect(apps.getByRole("button", { name: /^ChatGPT/ })).toBeVisible();
  await expect(apps.getByRole("button", { name: /^Claude/ })).toHaveCount(0);
});

test("a link to a part of the one-page Home leads to where that part is now", async ({ page }) => {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await signIn(page.context(), owner);

  await page.goto(`/exomem/home#${HOME_YOUR_DATA_ANCHOR}`);
  await expect(page).toHaveURL(new RegExp(`/exomem/home/settings#${HOME_YOUR_DATA_ANCHOR}$`));
  // The section is drawn after Home reads its data, so the browser has no target at load.
  await expect(page.getByRole("heading", { name: "Your data", exact: true })).toBeInViewport({
    ratio: 1,
  });

  for (const anchor of [HOME_TENANT_LOCK_ANCHOR, HOME_CONNECTED_SERVICES_ANCHOR]) {
    await page.goto(`/exomem/home#${anchor}`);
    await expect(page).toHaveURL(new RegExp(`/exomem/home/settings#${anchor}$`));
  }

  await page.goto(`/exomem/home#${HOME_INSTRUCTIONS_ANCHOR}`);
  await expect(page).toHaveURL(new RegExp(`/exomem/home/apps#${HOME_INSTRUCTIONS_ANCHOR}$`));
  await expect(page.locator(`#${HOME_INSTRUCTIONS_ANCHOR}`)).toBeInViewport({ ratio: 1 });
});

test("a level set for an app reaches the cell and is still set after a reload", async ({
  page,
}) => {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await connectApp(owner, { platform: "openai" });
  await openHome(page, owner, "/apps");
  await page
    .getByRole("group", { name: "Your apps" })
    .getByRole("button", { name: /^Claude/ })
    .click();
  const level = page.getByRole("group", { name: "How much Evermatter joins in for Claude" });
  // One level holds for every chat app, which the panel says before the change.
  await expect(page.getByText("Also changes ChatGPT.", { exact: true })).toBeVisible();

  await level.getByRole("button", { name: "Light" }).click();

  await expect(level.getByRole("button", { name: "Light" })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
  expect((await cellState(owner)).levels.conversation).toBe("light");
  await page.reload();
  await page
    .getByRole("group", { name: "Your apps" })
    .getByRole("button", { name: /^Claude/ })
    .click();
  await expect(level.getByRole("button", { name: "Light" })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
});

test("What’s new shows the cell's notes until the owner presses Got it, and stays gone after a reload", async ({
  page,
}) => {
  const owner = await createOwner();
  // The cell is a month old, so a release dated today is news to this owner.
  await pool.query(
    "UPDATE exomem_cloud_cells SET created_at = now() - interval '30 days' WHERE cell_id = $1",
    [owner.cellId]
  );
  await setCell(owner, {
    whatsNew: {
      version: "1.3.0",
      releases: [
        {
          version: "1.3.0",
          released_on: new Date().toISOString().slice(0, 10),
          notes: ["Search finds more of what you saved."],
          items: [{ title: "Better search", text: "Search finds more of what you saved." }],
        },
      ],
    },
  });
  await openHome(page, owner);
  const unread = page.getByRole("button", { name: "What’s new, not read yet", exact: true });
  await unread.click();
  const pane = page.getByRole("dialog", { name: /^What’s new/ });
  const change = pane.getByRole("button", { name: "Better search" });
  await expect(change).toHaveAttribute("aria-expanded", "false");
  await change.click();
  await expect(change).toHaveAttribute("aria-expanded", "true");
  await expect(pane.getByText("Search finds more of what you saved.")).toBeVisible();

  await pane.getByRole("button", { name: "Got it" }).click();

  await expect(pane).toHaveCount(0);
  await expect(unread).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("region", { name: "Apps" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^What’s new/ })).toHaveCount(0);
});

test("What’s new keeps the newest open and folds the rest by group", async ({ page }) => {
  const owner = await createOwner();
  await pool.query(
    "UPDATE exomem_cloud_cells SET created_at = now() - interval '30 days' WHERE cell_id = $1",
    [owner.cellId]
  );
  const items = [
    ...[1, 2, 3, 4, 5, 6].map((n) => ({
      title: `Search change ${n}`,
      text: `S${n}.`,
      group: "find",
    })),
    { title: "A list change", text: "L.", group: "lists" },
    { title: "A small repair", text: "R.", group: "fix" },
    { title: "Another repair", text: "Q.", group: "fix" },
  ];
  await setCell(owner, {
    whatsNew: {
      version: "1.3.0",
      releases: [
        {
          version: "1.3.0",
          released_on: new Date().toISOString().slice(0, 10),
          notes: items.map(({ text }) => text),
          items,
        },
      ],
    },
  });
  await openHome(page, owner);
  await page.getByRole("button", { name: "What’s new, not read yet", exact: true }).click();
  const pane = page.getByRole("dialog", { name: /^What’s new/ });
  await expect(pane.getByRole("button", { name: "Search change 4" })).toBeVisible();
  await expect(pane.getByRole("button", { name: "Search change 5" })).toBeHidden();
  await expect(pane.getByRole("button", { name: "A small repair" })).toBeHidden();
  const search = pane.getByRole("button", { name: "Finding things 2", exact: true });
  await expect(search).toHaveAttribute("aria-expanded", "false");
  await search.click();
  await expect(pane.getByRole("button", { name: "Search change 5" })).toBeVisible();
  await pane.getByRole("button", { name: "Smaller fixes 2", exact: true }).click();
  await expect(pane.getByRole("button", { name: "A small repair" })).toBeVisible();
});

test("in forced colours the level in use still stands out from its track", async ({ page }) => {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await page.emulateMedia({ forcedColors: "active" });
  await openHome(page, owner, "/apps");
  // The group is the track: an unmarked segment shows its colour through a transparent fill.
  const level = page.getByRole("group", { name: "How much Evermatter joins in for Claude" });
  const selected = level.getByRole("button", { name: "Maximal" });

  await expect(selected).toHaveAttribute("aria-pressed", "true");
  const track = await level.evaluate((group) => getComputedStyle(group).backgroundColor);
  expect(await selected.evaluate((button) => getComputedStyle(button).backgroundColor)).not.toBe(
    track
  );
});

test("a level changed elsewhere meets a conflict, and Home shows the level in use", async ({
  page,
}) => {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await openHome(page, owner, "/apps");
  const level = page.getByRole("group", { name: "How much Evermatter joins in for Claude" });
  await expect(level.getByRole("button", { name: "Maximal" })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
  // The assistant sets chat apps to Off while this page still shows the old level.
  await setCell(owner, { levels: { coding: "balanced", conversation: "off" } });

  await level.getByRole("button", { name: "Balanced" }).click();

  await expect(level.getByRole("button", { name: "Off" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("This changed elsewhere a moment ago.")).toBeVisible();
  expect((await cellState(owner)).levels.conversation).toBe("off");
});

test("an export packs, becomes ready, and Download follows a fresh link", async ({ page }) => {
  const owner = await createOwner();
  await openHome(page, owner, "/settings");
  const data = panel(page, "Your data");
  // A running account is told before it starts that its assistants pause.
  await expect(
    data.getByText("Your assistants pause for a few minutes.", { exact: true })
  ).toBeVisible();

  await data.getByRole("button", { name: "Export", exact: true }).click();

  await expect(
    data.getByText("Your assistants are back in a few minutes.", { exact: false })
  ).toBeVisible();
  const requested = await newestExport(owner);
  expect(requested?.observed_state).toBeNull();

  // cellctl packs it; the page shows the time limit from the row's own times.
  await markExportReady(requested!.export_id, 24);
  await page.reload();
  await expect(data.getByText(/^kept 24 h, until /)).toBeVisible();

  // The server hands out only an https link, as the object store's is; the browser's
  // route answers it here.
  const downloadUrl = `https://exports.example.test/${requested!.export_id}.zip`;
  await page.route(downloadUrl, (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-disposition": 'attachment; filename="exomem.zip"' },
      body: "PK",
    })
  );
  const download = page.waitForEvent("download");
  await data.getByRole("button", { name: "Download" }).click();
  // cellctl answers the link request that the click made, as it does in production.
  await expect.poll(async () => (await newestExport(owner))?.link_requested_at).not.toBeNull();
  await issueExportLink(requested!.export_id, downloadUrl);
  expect((await download).url()).toBe(downloadUrl);
});

test("an unowned checkout return offers sign-in recovery and dismissal", async ({ page }) => {
  // An owner who already pays returns from an old checkout link; the server refuses it.
  const owner = await createOwner();
  await openHome(page, owner);
  await expect(page.getByRole("heading", { name: "Connect your first app" })).toBeVisible();
  const transactionId = `txn_${"a".repeat(26)}`;
  await page.evaluate(
    ({ key, transactionId }) => {
      window.sessionStorage.setItem(key, transactionId);
      window.sessionStorage.setItem("checkout-test-sentinel", "keep");
    },
    { key: PENDING_TRANSACTION_KEY, transactionId }
  );
  await page.reload();

  const failure = page.getByRole("heading", { name: "Sign in again to continue", exact: true });
  await expect(failure).toBeVisible();
  await expect(
    page.getByText("This does not change any payment Paddle received.", { exact: false })
  ).toBeVisible();
  expect(new URL(page.url()).searchParams.has("_ptxn")).toBe(true);
  await expect(page.getByRole("button", { name: "Sign in again", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Not now", exact: true }).click();
  await expect(failure).toBeHidden();
  expect(new URL(page.url()).searchParams.has("_ptxn")).toBe(false);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Connect your first app" })).toBeVisible();
  await expect(failure).toBeHidden();
  expect(
    await page.evaluate((key) => window.sessionStorage.getItem(key), PENDING_TRANSACTION_KEY)
  ).toBeNull();
  expect(await page.evaluate(() => window.sessionStorage.getItem("checkout-test-sentinel"))).toBe(
    "keep"
  );
});

test("a confirmation email that cannot be sent deletes nothing, and Home says so", async ({
  page,
}) => {
  const owner = await createOwner();
  await refuseEmailTo(owner);
  await openHome(page, owner, "/settings");

  await panel(page, "Your data").getByRole("button", { name: "Delete Evermatter" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Evermatter" });
  await expect(dialog).toContainText("for good");
  await dialog.getByRole("button", { name: "Email me to confirm" }).click();

  await expect(dialog.getByRole("alert")).toHaveText("That didn’t finish. Try again in a minute.");
  expect(await tenantStatus(owner)).toBe("active");
  expect(await emailsTo(owner)).toEqual([]);
  await dialog.getByRole("button", { name: "Keep it" }).click();
  await expect(dialog).toBeHidden();
});

test("Delete emails a link, and the link deletes only after the owner confirms", async ({
  page,
}) => {
  const owner = await createOwner({ plan: "complimentary" });
  await openHome(page, owner, "/settings");

  await panel(page, "Your data").getByRole("button", { name: "Delete Evermatter" }).click();
  await page
    .getByRole("dialog", { name: "Delete Evermatter" })
    .getByRole("button", { name: "Email me to confirm" })
    .click();

  // The minutes come from the link's expiry that the server returns.
  const sent = page.getByRole("dialog", { name: "Check your email" });
  await expect(sent.getByText("It works for 15 minutes.", { exact: false })).toBeVisible();
  const [email] = await emailsTo(owner);
  // The email links to the configured public origin; the test opens the same path here.
  const link = email.textContent.match(/https:\/\/app\.example\.test(\/exomem\/delete#[\w-]+)/);
  expect(link).not.toBeNull();
  await page.goto(link![1]);
  await expect(page.getByText("There is no undo after you confirm.")).toBeVisible();
  // Opening the link reads the token from the address and clears it; nothing is deleted yet.
  expect(new URL(page.url()).hash).toBe("");
  expect(await tenantStatus(owner)).toBe("active");

  await page.getByRole("button", { name: "Permanently delete my Evermatter" }).click();

  await expect(page.getByRole("heading", { name: "Deletion is in progress" })).toBeFocused();
  await expect(
    page.getByText("Your shared Substrate identity and any other product", { exact: true })
  ).toBeVisible();
  // A complimentary account has no billing to cancel, so deletion may already be finished.
  expect(["deletion_pending", "deleted"]).toContain(await tenantStatus(owner));
});

test("a seeded reviewer signs in on the web and sees the sample account without billing or delete", async ({
  page,
}) => {
  // The two projects run at once, and each provider allows one active reviewer.
  const reviewer = await createReviewer(
    test.info().project.name.includes("phone") ? "openai" : "anthropic"
  );
  await connectApp(reviewer, { platform: "claude" });
  await setCell(reviewer, { noteCount: 40 });

  await page.goto("/exomem/sign-in");
  await page.getByRole("button", { name: startCopy.reviewerLink }).click();
  await page.getByLabel(reviewerCopy.username).fill(reviewer.username);
  await page.getByLabel(reviewerCopy.password).fill(reviewer.password);
  await page.getByRole("button", { name: reviewerCopy.primary }).click();
  await expect(page).toHaveURL(/\/exomem\/home$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  const ends = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" }).format(
    new Date(Date.now() + 20 * DAY)
  );
  await expect(page.getByText(/^Sample account · 40 example notes/)).toBeVisible();
  await expect(
    page.getByText(`It holds sample notes only and ends on ${ends}.`, { exact: false })
  ).toBeVisible();
  await page.goto("/exomem/home/apps");
  await page.getByRole("button", { name: /^Connection/ }).click();
  await expect(page.getByText(/^signed in · connected \d{1,2} \w+ · during review$/)).toBeVisible();
  await page.goto("/exomem/home/settings");
  await expect(page.getByText(`complimentary · ends ${ends}`)).toBeVisible();
  await expect(page.getByRole("button", { name: /billing/i })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Delete/ })).toHaveCount(0);
  await expect(
    page.getByText("Not on a reviewer account. We delete it when the review ends.")
  ).toBeVisible();
});

for (const theme of ["dark", "light"] as const) {
  test(`Home and the delete page in ${theme} have no serious accessibility violations, and Home holds still under reduced motion`, async ({
    page,
  }) => {
    const owner = await createOwner({
      storage: {
        usedBytes: 8_600_000_000,
        filesystemBytes: 10_000_000_000,
        observedAt: new Date().toISOString(),
      },
    });
    await connectApp(owner, { platform: "claude" });
    await setCell(owner, {
      noteCount: 12,
      events: [{ client: "claude-ai", action: "saved", items: 1, at: new Date().toISOString() }],
    });
    await page.addInitScript(
      (value) => window.localStorage.setItem("evermatter-theme-choice", value),
      theme
    );
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openHome(page, owner);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    // Reduced motion means no motion: the lit web, the mark and the live dot stand still.
    const moving = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("*")]
          .filter((element) => getComputedStyle(element).animationName !== "none")
          .map((element) => element.getAttribute("class") ?? element.tagName)
      );
    async function holdsUp(where: string) {
      expect(await seriousViolations(page), where).toEqual([]);
      expect(await moving(), where).toEqual([]);
    }
    await holdsUp("Overview");
    await page.goto("/exomem/home/settings");
    await expect(page.getByText("8.6 of 10 GB")).toBeVisible();
    await holdsUp("Settings");
    await page.goto("/exomem/home/apps");
    await holdsUp("Apps");
    await page.getByRole("button", { name: /^Connection/ }).click();
    await page.getByRole("button", { name: "Disconnect Claude", exact: true }).click();
    await holdsUp("the pane of an app");
    // A disconnected app's sign is drawn dimmed; its words must still read at AA.
    await page.getByRole("button", { name: "Disconnect Claude now" }).click();
    await expect(page.getByText(/^disconnected · /)).toBeVisible();
    await holdsUp("Apps with a disconnected app");
    await page.getByRole("button", { name: "Add an app" }).click();
    const pane = page.getByRole("dialog");
    await pane.getByRole("button", { name: /^Another app/ }).click();
    await expect(pane.getByText("Add Evermatter to it")).toBeVisible();
    // The address is the one the server configures, never one Home builds.
    await expect(pane.getByRole("group", { name: /connector or MCP settings/ })).toContainText(
      homeE2eEnvironment().mcpUrl
    );
    await holdsUp("the pane");

    await page.goto(`/exomem/delete#${await createDeletionLink(owner)}`);
    await expect(
      page.getByRole("button", { name: "Permanently delete my Evermatter" })
    ).toBeVisible();
    expect(await seriousViolations(page)).toEqual([]);
  });
}
