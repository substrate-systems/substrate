import { expect, type Locator } from "@playwright/test";
import { lockedCellRoutes } from "../../src/app/exomem/home/__tests__/home-lock-fixture";
import { createOwner, signIn, test } from "./seed";

test("both Resubscribe actions take the owner to Setup", async ({ page }) => {
  const owner = await createOwner({ plan: "cancelled" });
  await signIn(page.context(), owner);
  // Stop at the navigation. This test must never start a checkout.
  await page.route("**/exomem/setup", (route) =>
    route.fulfill({ contentType: "text/html", body: "Setup" })
  );
  // One in the notice on Overview, and one in the plan's row.
  for (const folder of ["", "/settings"]) {
    await page.goto(`/exomem/home${folder}`);
    await page.getByRole("button", { name: /Resubscribe$/ }).click();
    await expect(page).toHaveURL(/\/exomem\/setup$/);
  }
});

test("closing sign-in and lock dialogs gives the keyboard back to the opener", async ({ page }) => {
  const owner = await createOwner();
  await signIn(page.context(), owner);
  const { routes, recoveryCode } = await lockedCellRoutes();
  let enabled = false;
  await page.route("**/api/evermatter/status", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), tenantLock: true, lockNotices: [] },
    });
  });
  await page.route("**/api/exomem/cloud/lock", (route) =>
    route.fulfill({
      json: {
        success: true,
        ...routes.status,
        ...(!enabled && { enabled: false, ceremonyKeyRegistered: false, wraps: [] }),
      },
    })
  );
  await page.route("**/api/exomem/cloud/lock/unlock/code", (route) =>
    route.fulfill({ json: { success: true, ...routes.codeWrap } })
  );
  await page.route("**/api/evermatter/access/factors", async (route) => {
    const response = await route.fetch();
    const factors = await response.json();
    const date = new Date().toISOString();
    await route.fulfill({
      response,
      json: {
        ...factors,
        factorsOn: true,
        card: {
          ...factors.card,
          authenticatorApp: { id: "app", state: "active", createdAt: date, confirmedAt: date },
          reset: { state: "waiting", requestedAt: date, dueAt: date },
        },
      },
    });
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  /** Esc ends the dialog alone: what it came from shows again, with the focus on its opener. */
  async function escapeTo(opener: Locator, title: RegExp, section?: string) {
    await opener.press("Enter");
    await expect(dialog).toHaveAccessibleName(title);
    await page.keyboard.press("Escape");
    if (section) await expect(dialog).toHaveAccessibleName(section);
    else await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
  await page.goto("/exomem/home");
  await escapeTo(button("Check a factor"), /Confirm it’s you/);

  await page.goto("/exomem/home/settings");
  const signInRow = page.getByRole("button", { name: /^Sign-in/ });
  await signInRow.press("Enter");
  await escapeTo(button("Remove the authenticator app"), /Remove the authenticator/, "Sign-in");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(signInRow).toBeFocused();

  const lockRow = page.getByRole("button", { name: /^Tenant lock/ });
  await lockRow.press("Enter");
  await escapeTo(button("Set up the lock"), /Before you lock/, "Tenant lock");

  enabled = true;
  await page.reload();
  await lockRow.press("Enter");
  await escapeTo(button("Unlock…"), /Unlock your vault/, "Tenant lock");
  await button("Unlock…").press("Enter");
  await button("I lost every unlock method").click();
  await expect(dialog).toHaveAccessibleName(/Request without an unlock secret/);
  await page.keyboard.press("Escape");
  await expect(button("Unlock…")).toBeFocused();

  await button("Manage…").press("Enter");
  await button("Use the recovery code").click();
  await dialog.getByLabel("Recovery or contact code").fill(recoveryCode);
  await button("Unlock").click();
  await expect(dialog).toHaveAccessibleName(/Manage the tenant lock/);
  await button("Done").click();
  await expect(button("Manage…")).toBeFocused();
});
