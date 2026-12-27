// The Exomem theme: the device's colour scheme until a person picks one, applied before
// first paint, kept across navigation, and scoped to /exomem. Unit tests cover the inline
// script's branches; what only a browser shows is whether the real pages get it at the
// right moment. Theme handling does not depend on the viewport, so this spec runs in the
// desktop project only. The device is dark (playwright.config.ts) unless a test says so.

import { expect, test, type Page } from "@playwright/test";
import { notFoundCopy } from "../../src/app/exomem/_journey/copy";
import { storeTheme } from "./accessibility";

const root = (page: Page) => page.locator("html");

test("follows the device until a theme is picked, on the Exomem ground", async ({ page }) => {
  // The page follows device changes once its scripts have run; wait for them to load.
  await page.goto("/exomem/sign-in", { waitUntil: "networkidle" });

  await expect(root(page)).toHaveAttribute("data-evermatter", "");
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
  // The page itself, not just a panel, takes the Exomem ground.
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(10, 9, 8)");

  // The device switches at sunset or sunrise while the page is open: no reload needed.
  await page.emulateMedia({ colorScheme: "light" });
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(250, 248, 244)");

  await page.reload();
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  const control = page.getByRole("button", { name: "Theme: Auto", exact: true });
  await control.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitemradio", { name: "Auto", exact: true })).toBeFocused();
  await expect(page.getByRole("menuitemradio", { name: "Auto", exact: true })).toHaveAttribute(
    "aria-checked",
    "true"
  );
  await page.keyboard.press("End");
  await expect(page.getByRole("menuitemradio", { name: "Dark", exact: true })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(page.getByRole("menuitemradio", { name: "Auto", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(control).toBeFocused();
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("applies a stored light preference over a dark device before any app code runs", async ({
  page,
}) => {
  await storeTheme(page, "light");
  // Record the theme the moment <body> exists, before anything has painted.
  await page.addInitScript(() => {
    new MutationObserver((_, observer) => {
      if (!document.body) return;
      (window as unknown as { themeAtBody: string | null }).themeAtBody =
        document.documentElement.getAttribute("data-theme");
      observer.disconnect();
    }).observe(document, { childList: true, subtree: true });
  });
  // Without the app's scripts only the inline <head> script can set the theme.
  await page.route(
    (url) => url.pathname.startsWith("/_next/static/") && url.pathname.endsWith(".js"),
    (route) => route.abort()
  );

  await page.goto("/exomem/sign-in");

  expect(
    await page.evaluate(() => (window as unknown as { themeAtBody: string | null }).themeAtBody)
  ).toBe("light");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(250, 248, 244)");
});

test("keeps a menu preference across navigation and reload", async ({ page }) => {
  await page.goto("/exomem/design-system");
  await page.getByRole("button", { name: "Theme: Auto", exact: true }).first().click();
  await expect(page.getByRole("menuitemradio", { name: "Auto", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitemradio", { name: "Light", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Theme: Light", exact: true }).first()
  ).toBeFocused();
  await expect(root(page)).toHaveAttribute("data-theme", "light");

  await page.goto("/exomem");
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  await page.reload({ waitUntil: "networkidle" });
  await expect(root(page)).toHaveAttribute("data-theme", "light");

  // A picked theme stays when the device changes: light in a dark room is a choice. The
  // page's own listener was added first, so it has run once this one has counted the change.
  await page.evaluate(() => {
    const seen = window as unknown as { deviceChanges: number };
    seen.deviceChanges = 0;
    matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
      seen.deviceChanges += 1;
    });
  });
  const deviceChanges = () =>
    page.evaluate(() => (window as unknown as { deviceChanges: number }).deviceChanges);
  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(deviceChanges).toBe(1);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(deviceChanges).toBe(2);
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(250, 248, 244)");
});

test("clears the product theme on client-side navigation from an Exomem 404", async ({ page }) => {
  await storeTheme(page, "light");
  await page.goto("/exomem/does-not-exist");
  await expect(page.getByRole("heading", { name: notFoundCopy.title })).toBeVisible();
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  const documentStart = await page.evaluate(() => performance.timeOrigin);

  // The page links only to the product, so the router itself goes to a company page.
  await page.evaluate(() => {
    const { next } = window as unknown as { next: { router: { push(path: string): void } } };
    next.router.push("/");
  });
  await page.waitForURL("/");

  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
  await expect(root(page)).not.toHaveAttribute("data-evermatter");
  await expect(root(page)).not.toHaveAttribute("data-theme");
});
