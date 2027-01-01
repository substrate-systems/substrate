// Home's three pages under one frame: what stays while the page changes, where the keyboard goes,
// and that work which was started on one page goes on over the next.

import { expect, type Page } from "@playwright/test";
import { connectApp, createOwner, goTo, onPhone, signIn, test } from "./seed";

const title = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });
/** The pages' menu: in the header of a PC, and at the foot of a phone. */
const menu = (page: Page) =>
  page.getByRole("navigation", {
    name: onPhone() ? "Pages" : "Menu",
  });
/** Two pages that the menu leads to at this width: a phone's has no room for Apps and Settings. */
const inMenu = () =>
  (onPhone() ? ["Collections", "Plans"] : ["Settings", "Apps"]) as [string, string];

test("the header stays while the pages change, and the keyboard goes along", async ({ page }) => {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await signIn(page.context(), owner);
  await page.goto("/exomem/home");
  await expect(title(page, "Your memory is on")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  const header = await page.getByRole("banner").elementHandle();
  const place = () => page.getByRole("banner").boundingBox();
  const stood = await place();

  await page
    .getByRole("link", { name: /^Apps/ })
    .filter({ has: page.locator("h2") })
    .press("Enter");
  await expect(page).toHaveURL(/\/exomem\/home\/apps$/);
  await expect(title(page, "Apps")).toBeFocused();
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  expect(await header!.evaluate((element) => element.isConnected)).toBe(true);
  expect(await place()).toEqual(stood);

  // Esc goes back, and the focus returns to the tile.
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/exomem\/home$/);
  await expect(page.locator('[data-tile="apps"]')).toBeFocused();

  const [first, second] = inMenu();
  await menu(page).getByRole("link", { name: first }).click();
  await expect(title(page, first)).toBeFocused();
  await expect(menu(page).getByRole("link", { name: first })).toHaveAttribute(
    "aria-current",
    "page"
  );
  await menu(page).getByRole("link", { name: second }).click();
  await expect(title(page, second)).toBeVisible();

  await page.goBack();
  await expect(title(page, first)).toBeVisible();
  await page.goForward();
  await expect(title(page, second)).toBeVisible();
  expect(await header!.evaluate((element) => element.isConnected)).toBe(true);
  // Nothing of a page that went stays in the document.
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  await expect(page.locator("h1")).toHaveCount(1);
});

test("pages that follow fast upon each other end on the last one", async ({ page }) => {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await signIn(page.context(), owner);
  await page.goto("/exomem/home");
  await expect(title(page, "Your memory is on")).toBeVisible();
  const [first, second] = inMenu();
  for (const name of [second, first, second, first])
    await menu(page).getByRole("link", { name }).click();
  await expect(title(page, first)).toBeVisible();
  await expect(page.locator("h1")).toHaveCount(1);
  if (onPhone()) await goTo(page, "Settings");
  await expect(page).toHaveURL(/\/exomem\/home\/settings$/);
  await expect(title(page, "Settings")).toBeVisible();
  await expect(page.locator("h1")).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Your data", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Delete Evermatter" }).click();
  await expect(page.getByRole("dialog")).toHaveAccessibleName("Delete Evermatter");
});

test("under reduced motion a page is there at once", async ({ page }) => {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await signIn(page.context(), owner);
  await page.goto("/exomem/home");
  await goTo(page, "Apps");
  await expect(title(page, "Apps")).toBeVisible();
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
  await expect(page.locator("h1")).toHaveCount(1);
});

test("an app's tile opens Apps on that app, which stays the chosen one", async ({ page }) => {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await connectApp(owner, { platform: "openai" });
  await signIn(page.context(), owner);
  await page.goto("/exomem/home");
  await page
    .getByRole("region", { name: "Apps" })
    .getByRole("link", { name: /ChatGPT/ })
    .click();
  const chosen = page.getByRole("group", { name: "Your apps" }).getByRole("button", {
    name: /ChatGPT/,
  });
  await expect(chosen).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("region", { name: "ChatGPT" })).toBeVisible();
  await goTo(page, "Settings");
  await goTo(page, "Apps");
  await expect(chosen).toHaveAttribute("aria-pressed", "true");
});

test("the first app that connects takes its place on Overview", async ({ page }) => {
  const owner = await createOwner();
  await signIn(page.context(), owner);
  await page.goto("/exomem/home");
  await expect(title(page, "Connect your first app")).toBeVisible();
  const apps = page.getByRole("region", { name: "Apps" });
  await apps.getByRole("button", { name: "Claude Connect", exact: true }).click();
  const pane = page.getByRole("dialog");
  await expect(pane.getByText("Waiting for Claude")).toBeVisible();
  await connectApp(owner, { platform: "claude" });
  await expect(pane.getByText("Claude is connected")).toBeVisible();
  await expect(pane.getByRole("heading", { name: "Connected", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(pane).toHaveCount(0);
  await expect(title(page, "Your memory is on")).toBeVisible();
  await expect(apps.getByRole("link", { name: /Claude/ })).toBeVisible();
});

test("a draft stays while the owner looks at another page", async ({ page }) => {
  const owner = await createOwner();
  await signIn(page.context(), owner);
  await page.goto("/exomem/home");
  await page.getByRole("button", { name: "Add text or files", exact: true }).click();
  const draft = page.getByRole("dialog").getByRole("textbox", { name: "Paste text" });
  await draft.fill("An unfinished passage.");
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await goTo(page, "Settings");
  await page.getByRole("button", { name: /^Add text or files/ }).click();
  await expect(draft).toHaveValue("An unfinished passage.");
});

test("the web leans to the mouse, with Live view off and on", async ({ page }) => {
  test.skip(test.info().project.name.includes("phone"), "a phone has no mouse");
  const owner = await createOwner();
  await signIn(page.context(), owner);
  const lines = page.locator('svg[class*="lean"] line');
  for (const live of [false, true]) {
    await page.goto("/exomem/home/settings");
    if (live) await page.getByRole("switch", { name: /^Live view/ }).click();
    await page.goto("/exomem/home");
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await expect(page.locator('svg[class*="lean"]')).toBeAttached();
    await expect(lines).toHaveCount(0);
    await expect(async () => {
      await page.mouse.move(60, 200);
      await page.mouse.move(70, 230);
      expect(await lines.count()).toBeGreaterThan(0);
    }).toPass();
    // Catches the lean painting over the gold of the note that Live view lights.
    const [closest, gold] = await page.locator('svg[class*="lean"]').evaluate((lean) => {
      const probe = document.body.appendChild(document.createElement("i"));
      probe.style.color = "var(--exo-amber)";
      const colours = [
        getComputedStyle(lean.querySelector("circle")!).fill,
        getComputedStyle(probe).color,
      ];
      probe.remove();
      return colours;
    });
    expect(closest === gold).toBe(live);
  }
});

test("Live view is a choice of this browser and starts off", async ({ page }) => {
  const owner = await createOwner();
  await signIn(page.context(), owner);
  await page.goto("/exomem/home/settings");
  const live = page.getByRole("switch", { name: /^Live view/ });
  await expect(live).toHaveAttribute("aria-checked", "false");
  await live.click();
  await expect(live).toHaveAttribute("aria-checked", "true");
  await page.reload();
  await expect(live).toHaveAttribute("aria-checked", "true");
});

for (const width of [360, 375]) {
  test(`no page of Home scrolls sideways at ${width} px`, async ({ page }) => {
    const owner = await createOwner();
    for (const name of ["Notebook", "Editor", "A client with a long name"])
      await connectApp(owner, { platform: null, name });
    await connectApp(owner, { platform: "claude" });
    await page.setViewportSize({ width, height: 740 });
    await signIn(page.context(), owner);
    for (const folder of ["", "/apps", "/settings"]) {
      await page.goto(`/exomem/home${folder}`);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await expect(page.getByText("Service status")).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
        folder || "Overview"
      ).toBeLessThanOrEqual(0);
    }
  });
}

test("a page keeps its places when what it was loading arrives", async ({ page }) => {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await signIn(page.context(), owner);
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route("**/api/evermatter/**", async (route) => {
    await held;
    await route.continue();
  });
  // Where the first panel under the title begins, once the way in is over.
  const panel = async () => {
    const first = page
      .locator("main")
      .getByText(/^Apps$/)
      .last();
    await first.evaluate((node) =>
      Promise.all(
        document
          .getAnimations()
          .filter((way) => way.effect?.getComputedTiming().iterations === 1)
          .map((way) => way.finished.catch(() => {}))
      ).then(() => node.isConnected)
    );
    return Math.round((await first.boundingBox())!.y);
  };
  await page.goto("/exomem/home");
  await expect(title(page, "One moment.")).toBeVisible();
  await expect(page.locator("main").getByRole("link")).toHaveCount(0);
  const waiting = await panel();
  answer();
  await expect(title(page, "Your memory is on")).toBeVisible();
  await expect(page.locator('[data-tile="apps"]')).toBeVisible();
  expect(Math.abs((await panel()) - waiting)).toBeLessThanOrEqual(1);
});
