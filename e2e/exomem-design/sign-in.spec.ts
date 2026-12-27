// The change from a public page into sign-in, and into its code step, at each drawn size. The way
// from the top of the landing is in landing.spec.ts; the codes themselves need the server's
// database and are in exomem-journey/flows.spec.ts.

import { expect, test } from "@playwright/test";
import { codeCopy, failureCopy, startCopy } from "../../src/app/exomem/_journey/copy";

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
