// A wrong address: Evermatter's own page under /exomem, and the company's page everywhere else.

import { expect, test } from "@playwright/test";
import { notFoundCopy } from "../../src/app/exomem/_journey/copy";
import { blockingViolations, storeTheme, switchTheme } from "./accessibility";

test("a wrong Evermatter address answers 404 and leads back", async ({ page }) => {
  await storeTheme(page, "dark");
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const path of ["/exomem/does-not-exist", "/exomem/setup/does-not-exist"]) {
    expect((await page.goto(path))?.status(), path).toBe(404);
    await expect(page.getByRole("heading", { name: notFoundCopy.title })).toBeVisible();
  }
  await expect(page).toHaveTitle(notFoundCopy.tab);
  await expect(page.getByRole("link", { name: notFoundCopy.home })).toHaveAttribute(
    "href",
    "/exomem/home"
  );
  // The wordmark goes there too, by the same name.
  await expect(page.getByRole("link", { name: notFoundCopy.main }).last()).toHaveAttribute(
    "href",
    "/exomem"
  );
  expect(await blockingViolations(page)).toEqual([]);
  await switchTheme(page, "light");
  expect(await blockingViolations(page)).toEqual([]);
});

test("a wrong company address keeps the company's page", async ({ page }) => {
  expect((await page.goto("/does-not-exist"))?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "This page doesn't exist." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Endstate", exact: true }).first()).toBeVisible();
});
