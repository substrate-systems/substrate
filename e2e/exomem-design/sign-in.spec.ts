// The change from a public page into sign-in, and into its code step, at each drawn size. The way
// from the top of the landing is in landing.spec.ts; the codes themselves need the server's
// database and are in exomem-journey/flows.spec.ts.

import { expect, test } from "@playwright/test";
import {
  codeCopy,
  failureCopy,
  limitedCopy,
  sentCopy,
  startCopy,
} from "../../src/app/exomem/_journey/copy";

/** The addresses that the page asked an email for. */
let asked: string[];

test.beforeEach(async ({ page }) => {
  asked = [];
  await page.route("**/api/evermatter/access/start", (route) => {
    asked.push(route.request().postDataJSON().email);
    return route.fulfill({ status: 202, json: { retryAfterSeconds: 60, limitedBy: null } });
  });
});

// The two cases below catch a part of the page before, such as #start, that sign-in takes for the
// token of an old sign-in link: it then says that links no longer work, and drops the address.
test("an address goes along from a part of the landing", async ({ page }) => {
  await page.goto("/exomem#start");
  const start = page.locator("#start");
  await start.getByRole("link", { name: "Start with your email" }).click();
  await start.getByRole("textbox", { name: "Your email" }).fill("somebody@example.test");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/exomem\/sign-in$/);
  await expect(page.getByLabel(codeCopy.label)).toBeFocused();
  await expect(page.getByTitle("somebody@example.test")).toBeVisible();
  await expect.poll(() => asked).toEqual(["somebody@example.test"]);
});

test("the header opens the form from a part of the docs, without a word on old links", async ({
  page,
}) => {
  await page.goto("/exomem/docs#your-data");
  await page.getByRole("banner").getByRole("link", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/exomem\/sign-in$/);
  await expect(page.getByRole("heading", { name: startCopy.web.title })).toBeVisible();
  await expect(page.getByLabel(startCopy.emailLabel)).toBeEditable();
  await expect(page.getByText(failureCopy.linkRetired)).toHaveCount(0);
});

// React lets go of a page that leaves in two steps. Catches a press that falls between them: the
// browser would send the form itself and load sign-in anew, without the address, or give the focus
// to the button that goes. Also a press that reaches the step which has only begun to come.
test("the rest of a double press on the landing does not load sign-in again", async ({ page }) => {
  await page.goto("/exomem");
  await page.getByRole("link", { name: "Start with your email" }).first().click();
  const field = page.getByRole("textbox", { name: "Your email" });
  await field.fill("somebody@example.test");
  const input = await field.elementHandle();
  const second = input!.evaluate(
    (input: HTMLInputElement, leaving: string) =>
      new Promise((resolve) =>
        // Runs in the turn in which the page changes.
        new MutationObserver((_, watch) => {
          if (!input.closest(leaving)) return;
          watch.disconnect();
          const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
          const takesFocus = input.form!.dispatchEvent(press);
          let loads = true;
          addEventListener("submit", (event) => (loads = !event.defaultPrevented), { once: true });
          input.form!.requestSubmit();
          const step = document.querySelector("[data-step]")!;
          resolve({ takesFocus, loads, step: getComputedStyle(step).pointerEvents });
        }).observe(document.body, { childList: true, subtree: true })
      ),
    "[aria-hidden] > main"
  );
  await field.press("Enter");
  expect(await second).toEqual({ takesFocus: false, loads: false, step: "none" });
  await expect(page.getByLabel(codeCopy.label)).toBeFocused();
  await expect.poll(() => asked).toEqual(["somebody@example.test"]);
  expect(page.url()).toMatch(/\/exomem\/sign-in$/);
});

// Catches a field that takes no click at first, in a page that the browser opens and nobody can have
// pressed twice.
test("the email field takes a click as soon as it stands", async ({ page }) => {
  await page.addInitScript(() =>
    Object.assign(window, {
      firstPress: new Promise((resolve) =>
        new MutationObserver((_, watch) => {
          const field = document.querySelector('main input[name="email"]');
          if (!field) return;
          watch.disconnect();
          field.scrollIntoView({ block: "center", behavior: "instant" });
          const { x, y, width, height } = field.getBoundingClientRect();
          const pressed = document.elementFromPoint(x + width / 2, y + height / 2)!;
          const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
          resolve({ field: pressed === field, takesFocus: pressed.dispatchEvent(press) });
        }).observe(document, { childList: true, subtree: true })
      ),
    })
  );
  await page.goto("/exomem/sign-in");
  const first = await page.evaluate(() => Reflect.get(window, "firstPress"));
  expect(first).toEqual({ field: true, takesFocus: true });
});

// The code step comes where the form's button was. Catches the second click of a double click that
// opens the inbox in a new tab, or that takes the focus out of the field for the code.
test("the code step takes no click before it has come in", async ({ page }) => {
  await page.goto("/exomem/sign-in");
  await page.getByLabel(startCopy.emailLabel).fill("somebody@gmail.com");
  const inbox = "Open Gmail ↗";
  const second = page.evaluate(
    (inbox) =>
      new Promise((resolve) =>
        new MutationObserver((_, watch) => {
          const link = [...document.querySelectorAll("main a")].find(
            ({ textContent }) => textContent!.trim() === inbox
          );
          if (!link) return;
          watch.disconnect();
          link.scrollIntoView({ block: "center", behavior: "instant" });
          const { x, y, width, height } = link.getBoundingClientRect();
          const pressed = document.elementFromPoint(x + width / 2, y + height / 2)!;
          const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
          resolve({ inbox: link.contains(pressed), takesFocus: pressed.dispatchEvent(press) });
        }).observe(document.body, { childList: true, subtree: true })
      ),
    inbox
  );
  await page.getByRole("button", { name: startCopy.web.primary }).click();
  expect(await second).toEqual({ inbox: false, takesFocus: false });
  // Only looks whether a click would reach it, and waits until one does.
  await page.getByRole("link", { name: inbox }).click({ trial: true });
});

// The step for a refused request has a field for the code too. Catches the field of the step that goes
// where the focus, a typed or filled-in code, or a screen reader still finds it.
test("one field takes the code while a step that has one replaces another", async ({ page }) => {
  let limitedBy: "browser" | null = null;
  await page.route("**/api/evermatter/access/start", async (route) => {
    const json = { retryAfterSeconds: limitedBy ? 60 : 0, limitedBy };
    await route.fulfill({ status: 202, json });
    limitedBy = "browser";
  });
  await page.goto("/exomem/sign-in");
  await page.getByLabel(startCopy.emailLabel).fill("somebody@example.test");
  await page.getByRole("button", { name: startCopy.web.primary }).click();
  // The label does not show on a low phone, but it says that the server has answered.
  await expect(page.getByText(sentCopy.sentTo, { exact: true })).toBeAttached();
  const change = page.evaluate(
    () =>
      new Promise((resolve) =>
        new MutationObserver((_, watch) => {
          const goes = document.querySelector<HTMLInputElement>('[inert] input[name="code"]');
          if (!goes) return;
          watch.disconnect();
          const typesInto = document.activeElement;
          goes.focus();
          resolve({
            newFieldHasFocus: typesInto !== goes && typesInto?.getAttribute("name") === "code",
            oldTakesFocus: document.activeElement === goes,
            oldTakesText: !goes.readOnly,
            oldIsRead: !goes.closest('[aria-hidden="true"]'),
          });
        }).observe(document.body, { childList: true, subtree: true })
      )
  );
  await page.getByRole("button", { name: sentCopy.resend, exact: true }).click();
  expect(await change).toEqual({
    newFieldHasFocus: true,
    oldTakesFocus: false,
    oldTakesText: false,
    oldIsRead: false,
  });
  await expect(page.getByRole("heading", { name: limitedCopy.title.browser })).toBeVisible();
  await expect(page.locator('input[name="code"]')).toHaveCount(1);
});
