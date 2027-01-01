import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import {
  chooseCopy,
  codeCopy,
  otherAppCopy,
  sentCopy,
  startCopy,
} from "../../src/app/exomem/_journey/copy";
import { seedOwner, uniqueEmail } from "./seed";

/** However tall a step is, it stands midway between the header and the foot. */
async function expectJourneyCentered(page: Page) {
  const offset = await page
    .getByRole("main")
    .locator('[class*="column"]')
    .evaluate((column) => {
      const main = column.closest("main")!;
      const bounds = column.getBoundingClientRect();
      const top = document.querySelector("header")!.getBoundingClientRect().bottom;
      const bottom = main.querySelector('[class*="foot"]')!.getBoundingClientRect().top;
      return (bounds.top + bounds.bottom - top - bottom) / 2;
    });
  expect(Math.abs(offset)).toBeLessThanOrEqual(1);
}

test("email sign-in stays centered through an unreachable service and recovery", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/exomem/sign-in");
  const heading = page.getByRole("heading", { name: startCopy.web.title });
  await expect(heading).toBeVisible();
  await expect(heading).not.toBeFocused();
  await page.getByLabel(startCopy.emailLabel).fill(uniqueEmail("send-retry"));
  const send = page.getByRole("button", { name: startCopy.web.primary });
  await page.evaluate(() => document.fonts.ready);
  await expectJourneyCentered(page);
  const beforeHeading = (await heading.boundingBox())!;
  const beforeButton = (await send.boundingBox())!;
  const inputBounds = (await page.getByLabel(startCopy.emailLabel).boundingBox())!;
  // The line for a doubtful address and the bot check take no room until they say something.
  expect(beforeButton.y - inputBounds.y - inputBounds.height).toBe(18);
  // A lost network connection is the failure this case exercises.
  await page.route("**/api/evermatter/access/start", (route) => route.abort("failed"));
  await send.click();
  const unreachable = page.getByRole("heading", { name: "We can’t reach Evermatter" });
  await expect(unreachable).toBeFocused();
  await expect(page.getByRole("status")).toContainText("We can’t reach Evermatter");
  await expectJourneyCentered(page);
  const retry = page.getByRole("button", { name: "Try now", exact: true });
  const failedButton = await retry.boundingBox();
  await retry.click();
  await expect(retry).toBeFocused();
  await expect(retry).toBeEnabled();
  expect(await retry.boundingBox()).toEqual(failedButton);
  await expectJourneyCentered(page);

  await page.unroute("**/api/evermatter/access/start");
  await retry.click();
  // The code step gives its field the focus, so typing goes straight to the code (design 8).
  await expect(page.getByRole("heading", { name: sentCopy.title })).toBeVisible();
  await expect(page.getByLabel(codeCopy.label)).toBeFocused();
  await expect(unreachable).toHaveCount(0);
  await expectJourneyCentered(page);
  await page.getByRole("button", { name: "Change", exact: true }).click();
  await expect(page.getByLabel(startCopy.emailLabel)).toBeFocused();
  await expectJourneyCentered(page);
  expect((await heading.boundingBox())!.y).toBe(beforeHeading.y);
});

test("copying the setup address keeps the control width and surrounding content still", async ({
  page,
  context,
}) => {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/exomem/setup");
  const choose = page.getByRole("heading", { name: chooseCopy.title });
  await expect(choose).toBeVisible();
  await expectJourneyCentered(page);
  await page.getByRole("button", { name: chooseCopy.other.name }).click();
  const other = page.getByRole("heading", { name: otherAppCopy.title });
  await expect(other).toBeFocused();
  await expectJourneyCentered(page);
  const copy = page.getByRole("button", { name: /^Copy https:/ });
  await page.evaluate(() => document.fonts.ready);
  const before = await copy.boundingBox();
  // The icon makes room for the longer word; nothing outside the control may move.
  await page.evaluate(() => {
    type Shift = PerformanceEntry & { sources: { node: Node | null }[] };
    const shifts: string[] = [];
    Object.assign(window, { journeyShifts: shifts });
    new PerformanceObserver((entries) => {
      for (const { sources } of entries.getEntries() as Shift[])
        for (const { node } of sources)
          if (!node?.parentElement?.closest('button[aria-label^="Copy "]'))
            shifts.push(node?.textContent ?? "a removed part");
    }).observe({ type: "layout-shift" });
  });
  await copy.click();
  await expect(copy).toContainText("Copied");
  await expect(copy).toBeFocused();
  expect(await copy.boundingBox()).toEqual(before);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  expect(await page.evaluate(() => Reflect.get(window, "journeyShifts"))).toEqual([]);
});
