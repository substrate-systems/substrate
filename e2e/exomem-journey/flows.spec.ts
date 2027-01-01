// The journey as people walk it, against the real server and its database: a new person
// from their email to checkout, a returning owner's emailed code, an app's consent
// answered both ways, and setup noticing the app that just connected. Only Cloudflare
// (its documented test keys) and the apps' own callback pages stand in for the outside
// world.

import type { BrowserContext, Page } from "@playwright/test";
import type { CloudHomeLiveLevels } from "../../src/lib/exomem-hosted/cloud-home-mcp";
import { AFTER_CONNECT_MS, expect, test } from "./fixtures";
import {
  breakCopy,
  chooseCopy,
  codeCopy,
  consentCopy,
  failureCopy,
  handbackCopy,
  inviteCopy,
  joinedCopy,
  limitedCopy,
  otherAppCopy,
  sentCopy,
  startCopy,
  subscribeCopy,
  waitingCopy,
} from "../../src/app/exomem/_journey/copy";
import {
  authorizeRequest,
  expireOwnerSession,
  grantCount,
  invitationConsumed,
  openSelfRegistration,
  seedCapacity,
  seedClient,
  seedInvitation,
  seedOwner,
  seedSubscription,
  signInCodeFor,
  startCodeFor,
  uniqueEmail,
} from "./seed";

// Keep failed exchanges and their retries so transport failures remain diagnosable.
test.use({ trace: "retain-on-failure-and-retries" });

/** The code step opens before the server has answered. Its line changes once the email is sent. */
async function emailSent(page: Page) {
  await expect(page.getByText(sentCopy.sentTo, { exact: true })).toBeVisible();
}

async function startWithEmail(page: Page, email: string) {
  await page.goto("/exomem/sign-in");
  await page.getByLabel(startCopy.emailLabel).fill(email);
  await page.getByRole("button", { name: startCopy.web.primary }).click();
  await expect(page.getByRole("heading", { name: sentCopy.title })).toBeVisible();
  await emailSent(page);
}

/**
 * Types the emailed code into the slots' one field; the step signs in on the sixth digit. The role
 * leaves out the field of an earlier code step that still fades.
 */
async function typeCode(page: Page, code: string) {
  await page.getByRole("textbox", { name: codeCopy.label }).fill(code);
}

/** Stands in for an app's callback page and records each request that reaches it. */
async function appCallback(page: Page, origin: string): Promise<URL[]> {
  const reached: URL[] = [];
  await page.context().route(`${origin}/**`, async (route) => {
    reached.push(new URL(route.request().url()));
    await route.fulfill({ contentType: "text/plain", body: "the app" });
  });
  return reached;
}

test("a new person goes from their email to checkout", async ({ page }) => {
  await seedCapacity();
  const email = uniqueEmail("new");

  await startWithEmail(page, email);
  await expect(page.getByText(email, { exact: true })).toBeVisible();
  // The code field has the focus, so a phone's keyboard can offer the emailed code at once.
  await expect(page.getByLabel(codeCopy.label)).toBeFocused();
  // No provider serves example.test, so a phone offers its own mail app.
  if (test.info().project.use.isMobile)
    await expect(page.getByRole("link", { name: "Open your email app ↗" })).toHaveAttribute(
      "href",
      /^intent:/
    );

  await typeCode(page, await startCodeFor(email));

  await expect(page).toHaveURL(/\/exomem\/setup$/);
  await expect(page.getByRole("heading", { name: subscribeCopy.title })).toBeVisible();
});

// Catches a code step that stays on the page after the right code, or a wrong code that ends the
// step: one miss says so and keeps the step, and the right code then signs in.
test("a returning owner signs in with the emailed code after one wrong try", async ({ page }) => {
  const owner = await seedOwner("ready");

  await startWithEmail(page, owner.email);
  const code = await signInCodeFor(owner.email);
  const wrong = code === "000000" ? "111111" : "000000";
  await typeCode(page, wrong);
  // The refusal is the field's description, so a screen reader hears it with the field.
  await expect(page.getByLabel(codeCopy.label)).toHaveAccessibleDescription(codeCopy.wrong);
  await expect(page.getByLabel(codeCopy.label)).toHaveValue("");
  await expect(page.getByLabel(codeCopy.label)).toBeFocused();

  await typeCode(page, code);
  await expect(page).toHaveURL(/\/exomem\/home$/);
});

// Catches a limited request that set a new challenge cookie: the browser never sends the challenge
// to the start route, so the answer that sent nothing killed the code in the latest email. Also
// catches a code step that a reload does not open again.
test("the emailed code still signs in after a reload and a request that the limit refused", async ({
  page,
}) => {
  const owner = await seedOwner("ready");

  await startWithEmail(page, owner.email);
  const code = await signInCodeFor(owner.email);
  await page.reload();
  await expect(page.getByLabel(codeCopy.label)).toBeVisible();
  await page.getByRole("button", { name: sentCopy.change, exact: true }).click();
  await page.getByRole("button", { name: startCopy.web.primary }).click();
  await expect(page.getByRole("heading", { name: limitedCopy.title.browser })).toBeVisible();

  await typeCode(page, code);
  await expect(page).toHaveURL(/\/exomem\/home$/);
});

// Catches an old sign-in link that still redeems, or that leaves its token in the address bar.
test("a sign-in link from an older email redeems nothing and asks for the email", async ({
  page,
}) => {
  await page.goto("/exomem/sign-in#an-older-sign-in-token");
  await expect(page.getByText(failureCopy.linkRetired)).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
  await expect(page.getByLabel(startCopy.emailLabel)).toBeVisible();
  expect((await page.request.get("/api/evermatter/account")).status()).toBe(401);
});

test("an existing session opens Home without requesting another sign-in email", async ({
  page,
  context,
}) => {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  const starts: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/evermatter/access/start")
      starts.push(request.url());
  });

  await page.goto("/exomem/sign-in");
  await expect(page).toHaveURL(/\/exomem\/home$/);
  expect(starts).toEqual([]);
  const account = await (await page.request.get("/api/evermatter/account")).json();
  expect(account.account.email).toBe(owner.email);
});

test("a signed-in landing sends every account entry straight to Home", async ({
  page,
  context,
}) => {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  await page.goto("/exomem");

  const home = page.getByRole("link", { name: "Home", exact: true });
  await expect(home).toHaveAttribute("href", "/exomem/home");
  const actions = page.getByRole("link", { name: "Go to Home", exact: true });
  await expect(actions.first()).toBeVisible();
  for (const link of await actions.all()) {
    await expect(link).toHaveAttribute("href", "/exomem/home");
  }
  await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Start with your email", exact: true })).toHaveCount(
    0
  );
  await actions.first().click();
  await expect(page).toHaveURL(/\/exomem\/home$/);
  expect((await page.request.get("/api/evermatter/account")).status()).toBe(200);
});

test("a returning landing tab rechecks an expired session and a later sign-in", async ({
  page,
  context,
}) => {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  await page.goto("/exomem");
  await expect(page.getByRole("link", { name: "Home", exact: true })).toBeVisible();

  await expireOwnerSession(owner);
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await expect(page.getByRole("link", { name: "Sign in", exact: true })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Start with your email", exact: true }).first()
  ).toBeVisible();

  const signedIn = await seedOwner("ready");
  await context.addCookies(signedIn.cookies);
  await page.evaluate(() =>
    window.dispatchEvent(new StorageEvent("storage", { key: "evermatter-access-session" }))
  );
  await expect(page.getByRole("link", { name: "Home", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Go to Home", exact: true }).first()).toBeVisible();
});

test("an address typed on the landing gets one code, and a corrected one waits its minute", async ({
  page,
  context,
}) => {
  const starts: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/evermatter/access/start")
      starts.push(request.postDataJSON().email);
  });
  const typeOnLanding = async (email: string) => {
    await page.goto("/exomem");
    await page.getByRole("link", { name: "Start with your email", exact: true }).first().click();
    await page.getByRole("textbox", { name: "Your email" }).fill(email);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/exomem\/sign-in$/);
  };

  // One browser gets one email a minute whatever the address, so the page says that it sent none.
  const mistyped = uniqueEmail("landing-mistyped");
  await typeOnLanding(mistyped);
  await expect(page.getByRole("heading", { name: sentCopy.title })).toBeVisible();
  await emailSent(page);
  const corrected = uniqueEmail("landing-corrected");
  await typeOnLanding(corrected);
  await expect(page.getByRole("heading", { name: limitedCopy.title.browser })).toBeVisible();
  expect(starts).toEqual([mistyped, corrected]);

  // The same person a minute later, in a browser without that wait.
  await context.clearCookies();
  await typeOnLanding(corrected);
  await expect(page.getByRole("heading", { name: sentCopy.title })).toBeVisible();
  await expect(page.getByText(corrected, { exact: true })).toBeVisible();
  await emailSent(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: sentCopy.title })).toBeVisible();
  expect(starts).toEqual([mistyped, corrected, corrected]);
  await typeCode(page, await startCodeFor(corrected));
  await expect(page).not.toHaveURL(/\/exomem\/sign-in$/);
});

test("an expired server session keeps the email sign-in form usable", async ({ page, context }) => {
  const owner = await seedOwner("ready");
  await expireOwnerSession(owner);
  await context.addCookies(owner.cookies);

  await page.goto("/exomem/sign-in");
  await expect(page.getByLabel(startCopy.emailLabel)).toBeVisible();
  await expect(page.getByRole("button", { name: startCopy.web.primary })).toBeEnabled();
  expect((await page.request.get("/api/evermatter/account")).status()).toBe(401);
});

test("Change returns to the submitted address and focuses its field", async ({ page }) => {
  const email = uniqueEmail("correct-address");
  await startWithEmail(page, email);
  await page.getByRole("button", { name: "Change", exact: true }).click();
  await expect(page.getByLabel(startCopy.emailLabel)).toHaveValue(email);
  await expect(page.getByLabel(startCopy.emailLabel)).toBeFocused();
});

test("a forged tab notification cannot advance a different signed-in account", async ({
  page,
  context,
}) => {
  const expected = await seedOwner("ready");
  const other = await seedOwner("ready");
  await startWithEmail(page, expected.email);
  await context.addCookies(other.cookies);
  // Observe a new request: the sent view's unauthenticated poll can still be in flight.
  const checked = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === "/api/evermatter/access/session" &&
      request.method() === "POST"
  );
  await page.evaluate(() =>
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "evermatter-access-session",
        newValue: JSON.stringify({ email: "invented@example.test", destination: "/exomem/home" }),
      })
    )
  );
  const response = await (await checked).response();
  expect(response?.status()).toBe(200);
  expect(await response!.json()).toEqual({ authenticated: false });
  await expect(page.getByRole("heading", { name: sentCopy.title })).toBeVisible();
});

test("a replaced app request cannot advance the original waiting tab", async ({
  page,
  context,
}) => {
  const owner = await seedOwner("ready");
  const client = await seedClient({
    name: "Journey Waiting App",
    redirectUri: "https://waiting-app.example.test/callback",
    platform: null,
  });
  await page.goto(authorizeRequest(client).url);
  await page.getByLabel(startCopy.emailLabel).fill(owner.email);
  await page.getByRole("button", { name: startCopy.app(client.name).primary }).click();
  await expect(page.getByRole("heading", { name: sentCopy.title })).toBeVisible();
  await emailSent(page);
  const replacement = await context.newPage();
  await replacement.goto(authorizeRequest(client).url);
  await context.addCookies(owner.cookies);
  // Read the post-cookie exchange rather than an older unauthenticated poll.
  const checked = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === "/api/evermatter/access/session" &&
      request.method() === "POST"
  );
  await page.evaluate(() =>
    window.dispatchEvent(new StorageEvent("storage", { key: "evermatter-access-session" }))
  );
  const response = await (await checked).response();
  expect(response?.status()).toBe(200);
  expect(await response!.json()).toEqual({ authenticated: true, destination: null });
  await expect(page.getByRole("heading", { name: sentCopy.title })).toBeVisible();
  await replacement.close();
});

// This case opens the legacy path with the legacy scope names, the way a connection made before
// the Evermatter path does; the rest of the journey uses the Evermatter path.
test("the emailed code finishes an app's sign-in in its own window", async ({ page }) => {
  const owner = await seedOwner("ready");
  const client = await seedClient({
    name: "Journey Code App",
    redirectUri: "https://code-app.example.test/callback",
    platform: null,
  });
  await page.goto(authorizeRequest(client, { legacy: true }).url);
  await page.getByLabel(startCopy.emailLabel).fill(owner.email);
  await page.getByRole("button", { name: startCopy.app(client.name).primary }).click();
  await expect(
    page.getByRole("heading", { name: sentCopy.titleForApp(client.name) })
  ).toBeVisible();
  await emailSent(page);
  const code = await signInCodeFor(owner.email);

  // Pasted with the spacing the email's preview shows, the code continues the app's request.
  await typeCode(page, `${code.slice(0, 3)} ${code.slice(3)}`);
  await expect(page.getByRole("heading", { name: consentCopy.title(client.name) })).toBeVisible();
  await expect(page.getByRole("button", { name: consentCopy.connect, exact: true })).toBeVisible();
  expect((await page.context().cookies()).some((c) => c.name === "evermatter_session")).toBe(true);
});

// A new person starts from an app's request. The invitation's code, typed in the app's own window,
// admits the invitation: the covered invitation connects the app that asked.
test("the code of an invitation's email connects the app that asked, in its own window", async ({
  page,
}) => {
  await seedCapacity();
  const email = uniqueEmail("code-invitee");
  const invitation = await seedInvitation({ email, kind: "covered", inviterName: "Alex" });
  const client = await seedClient({
    name: "Journey Invitee App",
    redirectUri: "https://invitee-app.example.test/callback",
    platform: null,
  });
  const reached = await appCallback(page, "https://invitee-app.example.test");
  const request = authorizeRequest(client);

  await page.goto(request.url);
  await page.getByLabel(startCopy.emailLabel).fill(email);
  await page.getByRole("button", { name: startCopy.app(client.name).primary }).click();
  await expect(page.getByRole("heading", { name: sentCopy.title })).toBeVisible();
  await emailSent(page);
  // The request gave the open invitation a new token and queued its email, which carries the code.
  await typeCode(page, await startCodeFor(email, "invitation_waiting"));

  await page.waitForURL("https://invitee-app.example.test/**");
  expect(reached).toHaveLength(1);
  expect(reached[0]!.searchParams.get("state")).toBe(request.state);
  expect(reached[0]!.searchParams.get("code")).toBeTruthy();
  expect(await invitationConsumed(invitation.id)).toBe(true);
  expect(await grantCount(client)).toBe(1);
});

// The whole connection an assistant makes, through the real server and its database: it
// registers itself, opens the authorization with PKCE, its person signs in there with the
// emailed code and presses Connect, and the assistant exchanges the code for a token. The
// token then opens the owner's Cloud API, whose bearer check is the lookup the MCP gateway
// runs. Each step is tested on its own elsewhere; this catches a break between two of them,
// such as a resource, client or tenant that one step writes and the next does not accept.
test("a self-registered assistant's code sign-in ends in a token that opens its person's Cloud", async ({
  page,
  playwright,
}) => {
  const owner = await seedOwner("ready");
  await openSelfRegistration();
  const redirectUri = "https://assistant.example.test/callback";
  const registered = await page.request.post("/api/evermatter/oauth/register", {
    data: {
      client_name: "Journey Assistant",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
  });
  expect(registered.status()).toBe(201);
  const client = {
    clientId: ((await registered.json()) as { client_id: string }).client_id,
    redirectUri,
    name: "Journey Assistant",
  };
  const reached = await appCallback(page, "https://assistant.example.test");
  const request = authorizeRequest(client);

  await page.goto(request.url);
  await page.getByLabel(startCopy.emailLabel).fill(owner.email);
  await page.getByRole("button", { name: startCopy.app(client.name).primary }).click();
  await expect(page.getByRole("heading", { name: sentCopy.title })).toBeVisible();
  await emailSent(page);
  await typeCode(page, await signInCodeFor(owner.email));
  // The code opens the consent page by a navigation that nothing here waits for. Pressed before
  // React has the button, Connect posts its form, as it does without scripts, and the server
  // redirects to the app. Playwright offers no redirected request to a route, so it would miss
  // the stand-in and go to the DNS.
  const connect = page.getByRole("button", { name: consentCopy.connect, exact: true });
  const reactHasIt = (el: Element) =>
    Object.keys(el).some((key) => key.startsWith("__reactProps$"));
  await expect(async () => expect(await connect.evaluate(reactHasIt)).toBe(true)).toPass();
  await connect.click();
  await page.waitForURL("https://assistant.example.test/**", { timeout: 2 * AFTER_CONNECT_MS });
  expect(reached).toHaveLength(1);
  expect(reached[0]!.searchParams.get("state")).toBe(request.state);
  const code = reached[0]!.searchParams.get("code");
  expect(code).toBeTruthy();

  // The assistant's own calls carry no browser cookie.
  const assistant = await playwright.request.newContext({
    baseURL: process.env.EXOMEM_E2E_BASE_URL,
    extraHTTPHeaders: { "x-forwarded-for": "198.18.255.1" },
  });
  try {
    const exchanged = await assistant.post("/api/evermatter/oauth/token", {
      form: {
        grant_type: "authorization_code",
        code: code!,
        client_id: client.clientId,
        redirect_uri: redirectUri,
        code_verifier: request.verifier,
        resource: process.env.EXOMEM_CLOUD_MCP_URL!,
      },
    });
    expect(exchanged.status()).toBe(200);
    const token = (await exchanged.json()) as {
      access_token: string;
      token_type: string;
      scope: string;
    };
    expect(token.token_type.toLowerCase()).toBe("bearer");
    expect(token.scope).toBe("evermatter.read evermatter.write");

    const opened = await assistant.get("/api/evermatter/cloud/imports", {
      headers: { authorization: `Bearer ${token.access_token}` },
    });
    expect(opened.status()).toBe(200);
    // The same call with a token the server never issued is refused, so the 200 is the token's.
    const forged = await assistant.get("/api/evermatter/cloud/imports", {
      headers: { authorization: `Bearer ${"A".repeat(token.access_token.length)}` },
    });
    expect(forged.status()).toBe(401);
  } finally {
    await assistant.dispose();
  }
});

test("a denied theme save stays visible and does not claim an account preference", async ({
  page,
  context,
}) => {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  await page.goto("/exomem/home", { waitUntil: "networkidle" });
  await page.route("**/api/evermatter/account/preferences", (route) =>
    route.fulfill({
      status: 403,
      json: { error: { code: "FORBIDDEN", message: "The theme was not saved." } },
    })
  );
  await page.getByRole("button", { name: "Theme: Auto", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Light", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(
    page.getByRole("alert").filter({ hasText: "The theme was not saved." })
  ).toBeVisible();
  await page.unroute("**/api/evermatter/account/preferences");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme-choice", "auto");
});

test("a session answer from before Change cannot advance the corrected form", async ({ page }) => {
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requested: (() => void) | undefined;
  const reached = new Promise<void>((resolve) => {
    requested = resolve;
  });
  await page.route("**/api/evermatter/access/session", async (route) => {
    requested?.();
    await held;
    await route
      .fulfill({ json: { authenticated: true, destination: "/exomem/home" } })
      .catch(() => {});
  });
  const email = uniqueEmail("stale-answer");
  await startWithEmail(page, email);
  await reached;
  await page.getByRole("button", { name: "Change", exact: true }).click();
  release?.();
  await expect(page.getByLabel(startCopy.emailLabel)).toHaveValue(email);
  await expect(page.getByRole("heading", { name: startCopy.web.title })).toBeVisible();
});

test("Not now tells a web app no, and nothing is shared", async ({ page, context }) => {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  const client = await seedClient({
    name: "Journey Web App",
    redirectUri: "https://web-app.example.test/callback",
    platform: null,
  });
  const reached = await appCallback(page, "https://web-app.example.test");
  const request = authorizeRequest(client);

  await page.goto(request.url);
  await expect(page.getByRole("heading", { name: consentCopy.title(client.name) })).toBeVisible();
  await page.getByRole("button", { name: consentCopy.notNow }).click();

  await expect(
    page.getByRole("heading", { name: handbackCopy.declined.title(client.name) })
  ).toBeVisible();
  await page.waitForURL("https://web-app.example.test/**");
  expect(reached).toHaveLength(1);
  expect(reached[0]!.searchParams.get("error")).toBe("access_denied");
  expect(reached[0]!.searchParams.get("state")).toBe(request.state);
  expect(await grantCount(client)).toBe(0);
});

for (const reducedMotion of ["no-preference", "reduce"] as const)
  test(`Connect preserves its full completion before handing back (${reducedMotion})`, async ({
    page,
    context,
  }) => {
    await page.emulateMedia({ reducedMotion });
    const owner = await seedOwner("ready");
    await context.addCookies(owner.cookies);
    const client = await seedClient({
      name: "Journey Web App",
      redirectUri: "https://web-app.example.test/callback",
      platform: null,
    });
    const reached = await appCallback(page, "https://web-app.example.test");
    const request = authorizeRequest(client);

    await page.goto(request.url);
    const completed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/evermatter/oauth/authorize/complete"
    );
    await page.getByRole("button", { name: consentCopy.connect, exact: true }).click();
    expect((await completed).status()).toBe(200);
    expect(await grantCount(client)).toBe(1);
    if (reducedMotion === "no-preference") {
      await expect(
        page.getByRole("button", { name: consentCopy.connecting, exact: true })
      ).toBeVisible();
      // The answer came at once, yet the page says it connected only after the whole
      // field has lit: when its last note or link finishes, not when the tiles do.
      const { lighting, fieldLit, connectedAt } = await page.evaluate(async (title) => {
        const field = document.querySelector("main svg[data-alive-key]")!;
        const ends = field.getAnimations({ subtree: true }).map((animation) => {
          const timing = animation.effect!.getComputedTiming();
          return Number(timing.endTime) - Number(timing.localTime ?? 0);
        });
        const lit = performance.now() + Math.max(...ends);
        const at = await new Promise<number>((resolve) => {
          const look = () =>
            [...document.querySelectorAll("h1")].some((h) => h.textContent?.includes(title))
              ? resolve(performance.now())
              : requestAnimationFrame(look);
          look();
        });
        return { lighting: ends.length, fieldLit: lit, connectedAt: at };
      }, handbackCopy.title);
      expect(lighting).toBeGreaterThan(0);
      expect(connectedAt).toBeGreaterThanOrEqual(fieldLit - 50);
    }

    await expect(page.getByRole("heading", { name: handbackCopy.title })).toBeVisible({
      timeout: AFTER_CONNECT_MS,
    });
    // Wait for the visible mark's finite completion animations, not a guessed wall-clock delay.
    await page
      .getByRole("img", { name: "Evermatter", exact: true })
      .last()
      .evaluate(async (element) => {
        const finite = element
          .getAnimations({ subtree: true })
          .filter((animation) => animation.effect?.getTiming().iterations !== Infinity);
        await Promise.allSettled(finite.map((animation) => animation.finished));
      });
    expect(reached).toHaveLength(0);
    await page.waitForURL("https://web-app.example.test/**");
    expect(reached[0]!.searchParams.get("code")).toBeTruthy();
    expect(reached[0]!.searchParams.get("state")).toBe(request.state);
    expect(await grantCount(client)).toBe(1);
  });

// The answer to Connect can be lost after the server has already connected the app.
// The page must then say it could not confirm, never that nothing changed.
test("a lost answer to Connect is not reported as nothing changed", async ({ page, context }) => {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  const client = await seedClient({
    name: "Journey Web App",
    redirectUri: "https://web-app.example.test/callback",
    platform: null,
  });
  const served: number[] = [];
  await page.route("**/api/evermatter/oauth/authorize/complete", async (route) => {
    served.push((await route.fetch()).status());
    await route.abort("connectionreset");
  });

  await page.goto(authorizeRequest(client).url);
  await page.getByRole("button", { name: consentCopy.connect, exact: true }).click();

  await expect(
    page.getByRole("heading", { name: breakCopy.unconfirmed.title(client.name) })
  ).toBeVisible({ timeout: AFTER_CONNECT_MS });
  await expect(page.getByText(breakCopy.unconfirmed.lede(client.name))).toBeVisible();
  await expect(page.getByText(/Nothing changed/)).toHaveCount(0);
  // The server answered 200 and connected the app; only the answer was lost.
  expect(served).toEqual([200]);
  expect(await grantCount(client)).toBe(1);
});

// The route answers 500 when its store throws, and a store throws also when only the
// COMMIT acknowledgement is lost: the app is then connected. Here the attach really
// commits, and the page gets the 500 that such a lost acknowledgement produces.
test("a 500 from Connect is not reported as nothing changed", async ({ page, context }) => {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  const client = await seedClient({
    name: "Journey Web App",
    redirectUri: "https://web-app.example.test/callback",
    platform: null,
  });
  const served: number[] = [];
  await page.route("**/api/evermatter/oauth/authorize/complete", async (route) => {
    served.push((await route.fetch()).status());
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "server_error" }),
    });
  });

  await page.goto(authorizeRequest(client).url);
  await page.getByRole("button", { name: consentCopy.connect, exact: true }).click();

  await expect(
    page.getByRole("heading", { name: breakCopy.unconfirmed.title(client.name) })
  ).toBeVisible({ timeout: AFTER_CONNECT_MS });
  await expect(page.getByText(breakCopy.unconfirmed.lede(client.name))).toBeVisible();
  await expect(page.getByText(/Nothing changed/)).toHaveCount(0);
  expect(served).toEqual([200]);
  expect(await grantCount(client)).toBe(1);
});

// Any app can register itself under any name, "Claude" included. The page names where
// the answer goes, so a lookalike cannot pass as Claude while collecting codes elsewhere.
test("an app that names itself is shown with where its answer goes", async ({ page, context }) => {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  const client = await seedClient({
    name: "Claude",
    redirectUri: "https://lookalike.example.test/callback",
    platform: null,
    namedBy: "itself",
  });

  await page.goto(authorizeRequest(client).url);

  await expect(page.getByRole("heading", { name: consentCopy.title("Claude") })).toBeVisible();
  const line = (name: string) => page.locator("dt", { hasText: name }).locator("+ dd");
  await expect(line(consentCopy.origin.destination)).toHaveText("lookalike.example.test");
  await expect(line(consentCopy.origin.claimedName)).toHaveText("“Claude”");
  await expect(
    page.getByText(consentCopy.requestFrom("lookalike.example.test"), { exact: true })
  ).toBeVisible();
});

// The title of these steps holds the name that the app gave itself, before anyone signed in.
test("signed out, an app that names itself is shown with where its request comes from", async ({
  page,
}) => {
  const client = await seedClient({
    name: "Claude",
    redirectUri: "https://lookalike.example.test/callback",
    platform: null,
    namedBy: "itself",
  });
  const origin = page.getByText(consentCopy.requestFrom("lookalike.example.test"), { exact: true });

  await page.goto(authorizeRequest(client).url);
  const { title, primary } = startCopy.app("Claude");
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(origin).toBeVisible();

  await page.getByLabel(startCopy.emailLabel).fill(uniqueEmail("lookalike"));
  await page.getByRole("button", { name: primary }).click();
  await expect(page.getByRole("heading", { name: sentCopy.titleForApp("Claude") })).toBeVisible();
  await expect(origin).toBeVisible();
});

test("a read-only account keeps the connection an app has when it says no to a new one", async ({
  page,
  context,
}) => {
  const owner = await seedOwner("readonly");
  await context.addCookies(owner.cookies);
  const client = await seedClient({
    name: "Journey Terminal",
    redirectUri: "http://127.0.0.1:47125/callback",
    platform: null,
  });
  await appCallback(page, "http://127.0.0.1:47125");
  await page.goto(authorizeRequest(client).url);
  await page.getByRole("button", { name: consentCopy.connect, exact: true }).click();
  await expect(page.getByText(handbackCopy.loopback.lede(client.name))).toBeVisible({
    timeout: AFTER_CONNECT_MS,
  });

  await page.goto(authorizeRequest(client).url);
  await expect(
    page.getByRole("heading", { name: consentCopy.again.title(client.name) })
  ).toBeVisible();
  await expect(page.getByRole("button", { name: consentCopy.notNow })).toHaveCount(0);
  await page.getByRole("button", { name: consentCopy.again.keep }).click();
  await expect(page.getByRole("heading", { name: handbackCopy.kept.title })).toBeVisible();
  expect(await grantCount(client)).toBe(1);
});

test("Not now tells an app on this computer in the background, and the page stays", async ({
  page,
  context,
}) => {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  const client = await seedClient({
    name: "Journey Terminal",
    redirectUri: "http://127.0.0.1:47123/callback",
    platform: null,
  });
  const reached = await appCallback(page, "http://127.0.0.1:47123");
  const request = authorizeRequest(client);

  await page.goto(request.url);
  await page.getByRole("button", { name: consentCopy.notNow }).click();

  await expect(page.getByText(handbackCopy.declined.ledeLoopback(client.name))).toBeVisible();
  await expect.poll(() => reached.length).toBe(1);
  expect(reached[0]!.searchParams.get("error")).toBe("access_denied");
  expect(reached[0]!.searchParams.get("state")).toBe(request.state);
  expect(new URL(page.url()).pathname).toBe("/exomem/authorize");
});

test("setup notices the app that just connected", async ({ page, context }) => {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  const client = await seedClient({
    name: "Claude",
    redirectUri: "https://claude-app.example.test/callback",
    platform: "claude",
  });
  await appCallback(page, "https://claude-app.example.test");

  await page.goto("/exomem/setup");
  await page.getByRole("button", { name: /^Claude/ }).click();
  await expect(page.getByRole("heading", { name: waitingCopy.title("Claude") })).toBeVisible();
  // A new Claude account has no Evermatter in its list, so the step holds the address to paste.
  await expect(page.getByText(waitingCopy.addToClaude)).toBeVisible();
  await expect(
    page.getByRole("button", { name: `Copy ${process.env.EXOMEM_CLOUD_MCP_URL!}` })
  ).toBeVisible();

  // Claude opens the consent page in its own tab, and the person presses Connect there.
  const consent = await context.newPage();
  await consent.goto(authorizeRequest(client).url);
  await consent.getByRole("button", { name: consentCopy.connect, exact: true }).click();
  await consent.waitForURL("https://claude-app.example.test/**");

  await expect(page.getByRole("heading", { name: joinedCopy.title("Claude") })).toBeVisible({
    timeout: AFTER_CONNECT_MS,
  });
  await expect(page.getByText(joinedCopy.done("Claude"))).toBeVisible();
});

/** Connects Claude Code, an app without the plugin, from the setup page to its joined step. */
async function joinWithoutPlugin(page: Page, context: BrowserContext) {
  const owner = await seedOwner("ready");
  await context.addCookies(owner.cookies);
  const client = await seedClient({
    name: "Claude Code",
    redirectUri: "http://127.0.0.1:47125/callback",
    platform: null,
  });
  await appCallback(page, "http://127.0.0.1:47125");

  await page.goto("/exomem/setup");
  await page.getByRole("button", { name: new RegExp(`^${chooseCopy.other.name}`) }).click();
  await expect(page.getByRole("heading", { name: otherAppCopy.title })).toBeVisible();
  const consent = await context.newPage();
  await consent.goto(authorizeRequest(client).url);
  await consent.getByRole("button", { name: consentCopy.connect, exact: true }).click();
  await consent.close();

  await expect(page.getByRole("heading", { name: joinedCopy.title("Claude Code") })).toBeVisible({
    timeout: AFTER_CONNECT_MS,
  });
}

// Production keeps the Home channel off until a later cell release, and so does this
// server. A level picked on the joined step then stays on screen, and the page says it is
// not saved; it never promises or shows a save.
test("a level the cell cannot take yet stays picked and is not called saved", async ({
  page,
  context,
}) => {
  await joinWithoutPlugin(page, context);
  await expect(page.getByText(joinedCopy.ledeWithoutPlugin)).toBeVisible();
  await page.getByRole("button", { name: "Light", exact: true }).click();

  await expect(page.getByText(joinedCopy.notSaved, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Light", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
  await expect(page.getByText(/^Saved for/)).toHaveCount(0);
});

// The channel is off on this server, so the test answers its two calls in the browser.
// Every write loses its answer, as when the connection drops after the cell applied the
// level or before it did. The page reads the levels again and says what the cell holds.
test("a level save whose answer is lost reports what the cell holds", async ({ page, context }) => {
  const held: CloudHomeLiveLevels["levels"] = {
    coding: { level: "balanced" },
    conversation: { level: "balanced" },
  };
  let revision = 1;
  let writeLands = true;
  await page.route("**/api/evermatter/cloud/home/levels", async (route) => {
    if (route.request().method() === "PUT") {
      const { context: levelContext, level } = route.request().postDataJSON();
      if (writeLands) {
        held[levelContext as keyof typeof held] = { level };
        revision += 1;
      }
      return route.abort("connectionreset");
    }
    const view: CloudHomeLiveLevels = {
      state: "live",
      revision: `r${revision}`,
      writable: true,
      locked_by: null,
      levels: held,
    };
    return route.fulfill({ json: view });
  });
  await joinWithoutPlugin(page, context);
  await expect(page.getByText(joinedCopy.ledeSaving)).toBeVisible();

  await page.getByRole("button", { name: "Light", exact: true }).click();
  await expect(page.getByText(/^Saved for/)).toBeVisible();

  writeLands = false;
  await page.getByRole("button", { name: "Maximal", exact: true }).click();
  await expect(page.getByText(joinedCopy.notSaved, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Maximal", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
});

// A friend invitation for a new person: accepting it signs them in, and setup asks them to
// subscribe with the friend's price, never the usual one.
test("a friend's invitation leads to checkout at the friend price", async ({ page }) => {
  await seedCapacity();
  const { link } = await seedInvitation({
    email: uniqueEmail("friend"),
    kind: "friend",
    inviterName: "Alex",
  });

  await page.goto(link);
  await page.getByRole("button", { name: inviteCopy.accept }).click();

  await expect(page).toHaveURL(/\/exomem\/setup$/);
  await expect(page.getByText("Alex’s friend price", { exact: true })).toBeVisible();
  await expect(page.getByText("Due today", { exact: true })).toBeVisible();
});

// An owner on a paid plan answers a friend's invitation. Paddle cannot confirm the plan
// here (no friend discount is configured), so the server answers 503
// FRIEND_PRICE_UNAVAILABLE: the page says it did not finish, the answer can be given
// again, and the invitation stays usable.
test("an owner's answer that Paddle cannot confirm stays open to try again", async ({
  page,
  context,
}) => {
  const owner = await seedOwner("ready");
  await seedSubscription(owner);
  await context.addCookies(owner.cookies);
  const invitation = await seedInvitation({
    email: owner.email,
    kind: "friend",
    inviterName: "Alex",
  });

  await page.goto(invitation.link);
  await page.getByRole("button", { name: inviteCopy.existing.keep }).click();

  await expect(page.getByText(inviteCopy.existing.notFinished, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: inviteCopy.existing.keep })).toBeEnabled();
  expect(await invitationConsumed(invitation.id)).toBe(false);
});
