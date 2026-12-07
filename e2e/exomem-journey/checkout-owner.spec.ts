import { test, expect } from "./fixtures";
import { seedOwner } from "./seed";

for (const firstState of ["open", "settled"] as const) {
  test(`a returned checkout first seen as ${firstState} resumes consent after reload`, async ({
    page,
    context,
  }) => {
    const owner = await seedOwner("preparing");
    await context.addCookies(owner.cookies);
    const confirmation = "checkout-fixture";
    const consent = `/exomem/authorize?confirmation=${confirmation}`;
    const transactionId = `txn_${"a".repeat(26)}`;
    let settled = firstState === "settled";
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === new URL(process.env.EXOMEM_E2E_BASE_URL!).origin
        ? route.continue()
        : route.abort()
    );
    await page.route("**/api/evermatter/billing/checkout", (route) => {
      expect(route.request().postDataJSON()).toEqual({ tenantId: owner.tenantId, transactionId });
      return route.fulfill({
        json: settled
          ? { success: true, state: "settled", redirectUrl: consent }
          : {
              success: true,
              state: "open",
              checkoutUrl: `https://checkout.example.test/?_ptxn=${transactionId}`,
            },
      });
    });
    await page.route(
      (url) => url.pathname === "/api/evermatter/status",
      (route) => route.fulfill({ json: { status: { state: "ready" } } })
    );
    await page.route(
      (url) =>
        url.pathname === "/exomem/authorize" &&
        url.searchParams.get("confirmation") === confirmation,
      (route) => route.fulfill({ body: "Consent destination" })
    );

    await page.goto(`/exomem/setup?_ptxn=${transactionId}`);
    const ready = page.getByRole("button", { name: "Add it to your assistant →" });
    if (settled) await expect(ready).toBeEnabled();
    await page.waitForURL((url) => !url.searchParams.has("_ptxn"));
    settled = true;
    await page.reload();
    await ready.click();
    await expect(page).toHaveURL((url) => url.pathname + url.search === consent);
  });
}

test("a paid checkout cannot use another sign-in's ready cell after its cookie changes", async ({
  page,
  context,
}) => {
  const original = await seedOwner("preparing");
  const switched = await seedOwner("ready");
  await context.addCookies(original.cookies);
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === new URL(process.env.EXOMEM_E2E_BASE_URL!).origin
      ? route.continue()
      : route.abort()
  );
  const rejection = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/evermatter/status" && response.status() === 403
  );
  await page.route(
    (url) => url.pathname === "/api/evermatter/status",
    async (route) => {
      expect(new URL(route.request().url()).searchParams.get("tenantId")).toBe(original.tenantId);
      await context.addCookies(switched.cookies);
      const response = await route.fetch({
        headers: {
          ...route.request().headers(),
          cookie: switched.cookies.map(({ name, value }) => `${name}=${value}`).join("; "),
        },
      });
      expect(response.status()).toBe(403);
      await route.fulfill({ response });
    }
  );
  await page.goto("/exomem/setup");
  await rejection;
  await expect(page.getByRole("heading", { name: "Sign in again to continue" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "You’re subscribed" })).toBeVisible();
  await expect(
    page.getByText("This does not change any payment Paddle received.", { exact: false })
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Add it to your assistant →" })).not.toBeVisible();
  await page.unrouteAll({ behavior: "wait" });
});

test("a returned checkout stops on permanent ownership rejection without claiming payment failure", async ({
  page,
  context,
}) => {
  const original = await seedOwner("preparing");
  const switched = await seedOwner("ready");
  await context.addCookies(original.cookies);
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === new URL(process.env.EXOMEM_E2E_BASE_URL!).origin
      ? route.continue()
      : route.abort()
  );
  const rejection = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/evermatter/billing/checkout" &&
      response.status() === 403
  );
  await page.route("**/api/evermatter/billing/checkout", async (route) => {
    expect(route.request().postDataJSON().tenantId).toBe(original.tenantId);
    await context.addCookies(switched.cookies);
    const response = await route.fetch({
      headers: {
        ...route.request().headers(),
        cookie: switched.cookies.map(({ name, value }) => `${name}=${value}`).join("; "),
        "x-evermatter-csrf": switched.cookies.find(({ name }) => name === "evermatter_csrf")!.value,
      },
    });
    expect(response.status()).toBe(403);
    await route.fulfill({ response });
  });
  await page.goto(`/exomem/setup?_ptxn=txn_${"a".repeat(26)}`);
  await rejection;
  await expect(page.getByRole("heading", { name: "Sign in again to continue" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in again", exact: true })).toBeVisible();
  await expect(page.getByText("Your payment didn’t finish.", { exact: false })).not.toBeVisible();
  await expect(page.getByRole("button", { name: "Add it to your assistant →" })).not.toBeVisible();
  await page.unrouteAll({ behavior: "wait" });
});
