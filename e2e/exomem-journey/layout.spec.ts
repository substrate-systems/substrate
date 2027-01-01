// Every journey step the real server can reach, at each drawn size and in both themes:
// the step stays usable, clear of the wordmark and the footer, and it passes the
// Exomem accessibility check.
// Each step is reached the way a person reaches it, from seeded accounts and apps.
//
// With JOURNEY_SHOTS set to a folder, each test also saves its screenshot there, for the
// design review; nothing compares against them.

import type { BrowserContext, Page } from "@playwright/test";
import { AFTER_CONNECT_MS, expect, test } from "./fixtures";
import {
  blockingViolations,
  runningAnimations,
  storeTheme,
  switchTheme,
} from "../exomem-design/accessibility";
import {
  breakCopy,
  chooseCopy,
  consentCopy,
  failureCopy,
  handbackCopy,
  inviteCopy,
  joinedCopy,
  otherAppCopy,
  reviewerCopy,
  sentCopy,
  sourceCopy,
  startCopy,
  signedInCopy,
  subscribeCopy,
  unknownAppCopy,
  waitingCopy,
} from "../../src/app/exomem/_journey/copy";
import { CLIENT_PLATFORM_LISTING_URLS } from "../../src/lib/exomem-hosted/client-platforms";
import {
  authorizeRequest,
  seedCapacity,
  seedClient,
  seedInvitation,
  seedOwner,
  uniqueEmail,
  type OwnerState,
} from "./seed";

type Step = {
  name: string;
  /** Brings the page to the step; it ends once the step shows. */
  open: (page: Page, context: BrowserContext) => Promise<void>;
  /** One of the longest steps: its foot may lie below a laptop's window, its actions never. */
  tall?: boolean;
};

/**
 * Steps that a phone of 390 × 844 scrolls to the foot of, and why. Every other step fits it;
 * "invite-covered" fits it with about 1 px to spare, so one more line there needs a place here.
 */
const TALL_ON_PHONE: Record<string, string> = {
  "reviewer-failed": "two fields, a sentence under them and a way back",
  "consent-reviewer": "two fields, a sentence under them and a way back",
  "invite-friend": "the inviter's note, the price and the choice of a monthly email",
  "setup-choose": "three apps, the way to Home and the signed-in line",
  "setup-joined-without-plugin": "the levels and the instructions to paste",
  "consent-connect": "the permissions with the app's origin, two actions and the signed-in line",
  "consent-preparing": "the permissions with the app's origin, two actions and the signed-in line",
  "consent-read-only": "the permissions, what read-only means, and three actions",
  "consent-read-only-longest-email": "the permissions, what read-only means, and three actions",
  "consent-long-name": "the longest name an app may have stands in the title and in the card",
};

const heading = (page: Page, name: string) =>
  expect(page.getByRole("heading", { name })).toBeVisible();

async function signedIn(context: BrowserContext, state: OwnerState, email?: string) {
  const owner = await seedOwner(state, email);
  await context.addCookies(owner.cookies);
  return owner;
}

/** An app registered by the operator: one on the web, or one on this computer. */
async function app(where: "web" | "computer") {
  return seedClient(
    where === "web"
      ? {
          name: "Claude",
          redirectUri: "https://claude-app.example.test/callback",
          platform: "claude",
        }
      : { name: "Claude Code", redirectUri: "http://127.0.0.1:47124/callback", platform: null }
  );
}

/**
 * This server has no Paddle credentials, so its invitation answers carry no price. Here
 * the answer gets the prices Paddle previews when it answers, so a step can show the
 * friend price that the decision route then applies; the decision itself stays real.
 */
async function withPaddlePrices(context: BrowserContext) {
  await context.route("**/api/evermatter/access/inspect", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (body.price?.reason === "price_unavailable") {
      body.price = {
        value: {
          usual: { amount: "1500", currencyCode: "EUR" },
          friend: { value: { amount: "1000", currencyCode: "EUR" }, reason: null },
        },
        reason: null,
      };
    }
    await route.fulfill({ response, json: body });
  });
}

/** The app's callback page, answered so a handback never leaves the test. */
async function answerApps(context: BrowserContext) {
  for (const origin of ["https://claude-app.example.test", "http://127.0.0.1:47124"]) {
    await context.route(`${origin}/**`, (route) =>
      route.fulfill({ contentType: "text/plain", body: "the app" })
    );
  }
}

async function stubChatGPTListing(context: BrowserContext): Promise<string[]> {
  const requests: string[] = [];
  await context.route("https://chatgpt.com/**", async (route) => {
    requests.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>ChatGPT listing fixture</title>",
    });
  });
  return requests;
}

async function consentFor(
  page: Page,
  context: BrowserContext,
  state: OwnerState | null,
  email?: string
) {
  if (state) await signedIn(context, state, email);
  const client = await app("web");
  await page.goto(authorizeRequest(client).url);
  return client;
}

async function connectFromApp(context: BrowserContext, where: "web" | "computer") {
  const client = await app(where);
  const consent = await context.newPage();
  // Like the step's own page, the app's page holds still: these checks are about layout.
  await consent.emulateMedia({ reducedMotion: "reduce" });
  await consent.goto(authorizeRequest(client).url);
  await consent.getByRole("button", { name: consentCopy.connect, exact: true }).click();
  await expect(consent.getByRole("heading", { name: handbackCopy.title })).toBeVisible({
    timeout: AFTER_CONNECT_MS,
  });
  await consent.close();
  return client;
}

const STEPS: Step[] = [
  {
    name: "start",
    open: async (page) => {
      await page.goto("/exomem/sign-in");
      await heading(page, startCopy.web.title);
    },
  },
  {
    name: "sent",
    open: async (page) => {
      await page.goto("/exomem/sign-in");
      await page.getByLabel(startCopy.emailLabel).fill(uniqueEmail("sent"));
      await page.getByRole("button", { name: startCopy.web.primary }).click();
      await heading(page, sentCopy.title);
      // The server has answered. A phone as low as 700 px leaves these words out.
      await expect(page.getByText(sentCopy.sentTo, { exact: true })).toBeAttached();
    },
  },
  {
    // A sign-in link from an email sent before sign-in moved to codes.
    name: "sign-in-retired-link",
    open: async (page) => {
      await page.goto("/exomem/sign-in#a-link-from-an-older-email");
      await expect(page.getByText(failureCopy.linkRetired)).toBeVisible();
    },
  },
  {
    // Two fields, the failure over them, and a sentence and a way back under them.
    name: "reviewer-failed",
    tall: true,
    open: async (page) => {
      await page.goto("/exomem/sign-in");
      await page.getByRole("button", { name: startCopy.reviewerLink }).click();
      await page.getByLabel(reviewerCopy.username).fill("not-a-reviewer");
      await page.getByLabel(reviewerCopy.password).fill("not-a-password");
      await page.getByRole("button", { name: reviewerCopy.primary }).click();
      await expect(page.getByText(reviewerCopy.failedOnWeb, { exact: true })).toBeVisible();
    },
  },
  {
    name: "invite",
    open: async (page) => {
      await seedCapacity();
      const { link } = await seedInvitation({ email: uniqueEmail("invite"), kind: "standard" });
      await page.goto(link);
      await heading(page, inviteCopy.standardTitle);
    },
  },
  {
    name: "invite-unusable",
    open: async (page) => {
      await page.goto("/exomem/invite#not-an-invitation");
      await heading(page, inviteCopy.unusable.title);
    },
  },
  {
    // A friend's invitation with their note. Paddle has no credentials here, so the
    // amount says it shows at checkout. The note, the price and the choice of a monthly
    // email together are taller than a laptop's window.
    name: "invite-friend",
    tall: true,
    open: async (page) => {
      const { link } = await seedInvitation({
        email: uniqueEmail("friend"),
        kind: "friend",
        inviterName: "Alex",
        note: "This is what I’ve been building. I’d love to know what you think.",
      });
      await page.goto(link);
      await heading(page, inviteCopy.friendTitle("Alex"));
      await expect(page.getByText(inviteCopy.price.atCheckout)).toBeVisible();
    },
  },
  {
    name: "invite-covered",
    open: async (page) => {
      const { link } = await seedInvitation({
        email: uniqueEmail("covered"),
        kind: "covered",
        inviterName: "Alex",
      });
      await page.goto(link);
      await heading(page, inviteCopy.friendTitle("Alex"));
      await expect(page.getByText(inviteCopy.price.nothingToPay)).toBeVisible();
    },
  },
  {
    // The invited address already has an Exomem, and this browser is signed in as it.
    name: "invite-existing",
    open: async (page, context) => {
      const owner = await signedIn(context, "ready");
      await withPaddlePrices(context);
      const { link } = await seedInvitation({
        email: owner.email,
        kind: "friend",
        inviterName: "Alex",
      });
      await page.goto(link);
      await heading(page, inviteCopy.existing.title);
      await expect(
        page.getByRole("button", { name: inviteCopy.existing.useFriendPrice("Alex") })
      ).toBeVisible();
      await expect(page.getByText(inviteCopy.price.perMonth("€10"))).toBeVisible();
    },
  },
  {
    // Paddle did not answer: neither the friend price nor a refusal, and a way to ask again.
    name: "invite-existing-unchecked",
    open: async (page, context) => {
      const owner = await signedIn(context, "ready");
      const { link } = await seedInvitation({
        email: owner.email,
        kind: "friend",
        inviterName: "Alex",
      });
      await page.goto(link);
      await heading(page, inviteCopy.existing.title);
      await expect(page.getByText(inviteCopy.existing.unchecked("Alex"))).toBeVisible();
    },
  },
  {
    name: "invite-existing-signed-out",
    open: async (page) => {
      const owner = await seedOwner("ready");
      const { link } = await seedInvitation({
        email: owner.email,
        kind: "friend",
        inviterName: "Alex",
      });
      await page.goto(link);
      await heading(page, inviteCopy.existing.title);
      await expect(page.getByText(inviteCopy.existing.signIn("Alex"))).toBeVisible();
    },
  },
  {
    // An owner who has not paid yet takes the friend price to their first checkout.
    name: "invite-applied-at-checkout",
    open: async (page, context) => {
      const owner = await signedIn(context, "unpaid");
      await withPaddlePrices(context);
      const { link } = await seedInvitation({
        email: owner.email,
        kind: "friend",
        inviterName: "Alex",
      });
      await page.goto(link);
      await page.getByRole("button", { name: inviteCopy.existing.useFriendPrice("Alex") }).click();
      await heading(page, inviteCopy.appliedOnResubscribe.title);
      await expect(page.getByText(inviteCopy.appliedOnResubscribe.done)).toBeVisible();
    },
  },
  {
    name: "invite-kept",
    open: async (page, context) => {
      const owner = await signedIn(context, "ready");
      const { link } = await seedInvitation({ email: owner.email, kind: "standard" });
      await page.goto(link);
      await page.getByRole("button", { name: inviteCopy.existing.keep }).click();
      await heading(page, inviteCopy.kept.title);
    },
  },
  {
    // The inline checkout retains the account's friend offer without inventing a price.
    name: "setup-subscribe-friend",
    open: async (page) => {
      await seedCapacity();
      const { link } = await seedInvitation({
        email: uniqueEmail("friend"),
        kind: "friend",
        inviterName: "Alex",
      });
      await page.goto(link);
      await page.getByRole("button", { name: inviteCopy.accept }).click();
      await heading(page, subscribeCopy.title);
      await expect(page.getByText("Alex’s friend price", { exact: true })).toBeVisible();
    },
  },
  {
    name: "setup-subscribe",
    open: async (page, context) => {
      await signedIn(context, "unpaid");
      await page.goto("/exomem/setup");
      await heading(page, subscribeCopy.title);
    },
  },
  {
    // Paid, while the Exomem starts: the page waits for it to be ready.
    name: "setup-preparing",
    open: async (page, context) => {
      await signedIn(context, "preparing");
      await page.goto("/exomem/setup");
      await heading(page, "You’re subscribed");
      // The button keeps its place but shows only once the Exomem is ready.
      await expect(
        page.getByRole("button", { name: "Add it to your assistant →" })
      ).not.toBeVisible();
    },
  },
  {
    name: "setup-choose",
    open: async (page, context) => {
      await signedIn(context, "ready");
      await page.goto("/exomem/setup");
      await heading(page, chooseCopy.title);
      // A phone draws a sign for what each choice does; its words stay in the button's name.
      for (const name of ["Claude", "ChatGPT"])
        await expect(
          page.getByRole("button", { name: new RegExp(`^${name}.*${chooseCopy.open(name)}`) })
        ).toBeVisible();
      await expect(
        page.getByRole("button", {
          name: new RegExp(`^${chooseCopy.other.name}.*${chooseCopy.other.cta}`),
        })
      ).toBeVisible();
    },
  },
  {
    name: "setup-waiting",
    open: async (page, context) => {
      await signedIn(context, "ready");
      const listingRequests = await stubChatGPTListing(context);
      await page.goto("/exomem/setup");
      const listing = page.waitForEvent("popup");
      await page.getByRole("button", { name: /^ChatGPT/ }).click();
      const popup = await listing;
      await expect(popup).toHaveURL(CLIENT_PLATFORM_LISTING_URLS.openai);
      expect(listingRequests).toContain(CLIENT_PLATFORM_LISTING_URLS.openai);
      await popup.close();
      await heading(page, waitingCopy.title("ChatGPT"));
      // The listing opens at Exomem itself, so the step asks for no search.
      await expect(page.getByText(waitingCopy.atListing.openai!, { exact: false })).toBeVisible();
    },
  },
  {
    name: "setup-other",
    open: async (page, context) => {
      await signedIn(context, "ready");
      await page.goto("/exomem/setup");
      await page.getByRole("button", { name: new RegExp(`^${chooseCopy.other.name}`) }).click();
      await heading(page, otherAppCopy.title);
    },
  },
  {
    // The tallest step: an app without the plugin gets the instructions to paste, and a
    // picked level that this server cannot save says so.
    name: "setup-joined-without-plugin",
    tall: true,
    open: async (page, context) => {
      await signedIn(context, "ready");
      await answerApps(context);
      await page.goto("/exomem/setup");
      await page.getByRole("button", { name: new RegExp(`^${chooseCopy.other.name}`) }).click();
      await heading(page, otherAppCopy.title);
      await connectFromApp(context, "computer");
      await expect(
        page.getByRole("heading", { name: joinedCopy.title("Claude Code") })
      ).toBeVisible({ timeout: 10_000 });
      await expect(page.getByText(joinedCopy.ledeWithoutPlugin)).toBeVisible();
      await page.getByRole("button", { name: "Light", exact: true }).click();
      await expect(page.getByText(joinedCopy.notSaved, { exact: true })).toBeVisible();
    },
  },
  {
    // Signed out from setup: the sign-in step keeps the reviewer's entry.
    name: "setup-switched",
    open: async (page, context) => {
      await signedIn(context, "ready");
      await page.goto("/exomem/setup");
      await page.getByRole("button", { name: signedInCopy.switchAccount }).click();
      await heading(page, startCopy.web.title);
      await expect(page.getByRole("button", { name: startCopy.reviewerLink })).toBeVisible();
    },
  },
  {
    name: "setup-ended",
    open: async (page, context) => {
      await signedIn(context, "ended");
      await page.goto("/exomem/setup");
      await heading(page, breakCopy.ended.title);
    },
  },
  {
    name: "setup-paused",
    open: async (page, context) => {
      await signedIn(context, "paused");
      await page.goto("/exomem/setup");
      await heading(page, breakCopy.paused.title);
    },
  },
  {
    name: "setup-suspended",
    open: async (page, context) => {
      await signedIn(context, "suspended");
      await page.goto("/exomem/setup");
      await heading(page, breakCopy.suspended.title);
    },
  },
  {
    name: "consent-signed-out",
    open: async (page, context) => {
      await consentFor(page, context, null);
      await heading(page, startCopy.app("Claude").title);
    },
  },
  {
    name: "consent-reviewer",
    open: async (page, context) => {
      await consentFor(page, context, null);
      await page.getByRole("button", { name: startCopy.reviewerLink }).click();
      await heading(page, reviewerCopy.title);
    },
  },
  {
    name: "consent-subscribe",
    open: async (page, context) => {
      await consentFor(page, context, "unpaid");
      await heading(page, subscribeCopy.title);
      await expect(
        page.getByText(consentCopy.requestFrom("claude-app.example.test"), { exact: true })
      ).toBeVisible();
    },
  },
  {
    // The app's inline checkout retains the same friend offer.
    name: "consent-subscribe-friend",
    open: async (page, context) => {
      await seedCapacity();
      const { link } = await seedInvitation({
        email: uniqueEmail("friend"),
        kind: "friend",
        inviterName: "Alex",
      });
      await page.goto(link);
      await page.getByRole("button", { name: inviteCopy.accept }).click();
      await heading(page, subscribeCopy.title);
      await consentFor(page, context, null);
      await heading(page, subscribeCopy.title);
      await expect(page.getByText("Alex’s friend price", { exact: true })).toBeVisible();
    },
  },
  {
    name: "consent-connect",
    open: async (page, context) => {
      await consentFor(page, context, "ready");
      await heading(page, consentCopy.title("Claude"));
    },
  },
  {
    name: "consent-preparing",
    open: async (page, context) => {
      await consentFor(page, context, "preparing");
      await expect(page.getByText(consentCopy.preparing)).toBeVisible();
    },
  },
  {
    name: "consent-read-only",
    tall: true,
    open: async (page, context) => {
      await consentFor(page, context, "readonly");
      await expect(page.getByText(consentCopy.readOnly.lede)).toBeVisible();
    },
  },
  {
    // The tallest step with the longest address an email can have (254 characters): the
    // signed-in line takes at most two lines, so the step still fits.
    name: "consent-read-only-longest-email",
    tall: true,
    open: async (page, context) => {
      const local = uniqueEmail("readonly").split("@")[0]!.padEnd(64, "x");
      const domain = `${"d".repeat(63)}.${"e".repeat(63)}.${"f".repeat(56)}.test`;
      await consentFor(page, context, "readonly", `${local}@${domain}`);
      await expect(page.getByText(consentCopy.readOnly.lede)).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const main = page.getByRole("main");
      const theme = main.getByRole("button", { name: /^Theme:/ });
      await expect(theme).toBeVisible();
      const control = (await theme.boundingBox())!;
      const wordmark = (await main.getByRole("img", { name: "Evermatter" }).first().boundingBox())!;
      const viewport = page.viewportSize()!;
      expect(control.x).toBeGreaterThanOrEqual(wordmark.x + wordmark.width);
      expect(control.x + control.width).toBeLessThanOrEqual(viewport.width);
      expect(control.y).toBeGreaterThanOrEqual(0);
      expect(control.y + control.height).toBeLessThanOrEqual(viewport.height);
    },
  },
  {
    name: "consent-ended",
    open: async (page, context) => {
      await consentFor(page, context, "ended");
      await heading(page, breakCopy.ended.title);
    },
  },
  {
    name: "consent-paused",
    open: async (page, context) => {
      await consentFor(page, context, "paused");
      await heading(page, breakCopy.paused.title);
    },
  },
  {
    name: "consent-suspended",
    open: async (page, context) => {
      await consentFor(page, context, "suspended");
      await heading(page, breakCopy.suspended.title);
    },
  },
  {
    // The longest name an app may give itself, as one word: it wraps, whole, on a phone. It
    // takes several lines in the title and in the card on every size.
    name: "consent-long-name",
    tall: true,
    open: async (page, context) => {
      await signedIn(context, "ready");
      const client = await seedClient({
        name: "W".repeat(64),
        redirectUri: "https://claude-app.example.test/callback",
        platform: null,
        namedBy: "itself",
      });
      await page.goto(authorizeRequest(client).url);
      await heading(page, consentCopy.title(client.name));
    },
  },
  {
    // An app Exomem does not know, or no longer admits: a plain page, not an error body.
    name: "unknown-app",
    open: async (page) => {
      await page.goto(
        authorizeRequest({
          clientId: "retired-app",
          redirectUri: "https://claude-app.example.test/callback",
          name: "",
        }).url
      );
      await heading(page, unknownAppCopy.title);
    },
  },
  {
    name: "consent-expired",
    open: async (page) => {
      await page.goto("/exomem/authorize");
      await heading(page, breakCopy.expired.title);
    },
  },
  {
    name: "consent-again-then-kept",
    open: async (page, context) => {
      await signedIn(context, "ready");
      await answerApps(context);
      const client = await connectFromApp(context, "computer");
      await page.goto(authorizeRequest(client).url);
      await heading(page, consentCopy.again.title(client.name));
      await page.getByRole("button", { name: consentCopy.again.keep }).click();
      await heading(page, handbackCopy.kept.title);
      await expect(
        page.getByText(handbackCopy.kept.done(client.name), { exact: true })
      ).toBeVisible();
    },
  },
  {
    name: "handback-on-this-computer",
    open: async (page, context) => {
      await signedIn(context, "ready");
      await answerApps(context);
      const client = await seedClient({
        name: "W".repeat(64),
        redirectUri: "http://127.0.0.1:47124/callback",
        platform: null,
      });
      await page.goto(authorizeRequest(client).url);
      await page.getByRole("button", { name: consentCopy.connect, exact: true }).click();
      await expect(page.getByText(handbackCopy.loopback.lede(client.name))).toBeVisible({
        timeout: AFTER_CONNECT_MS,
      });
      const status = page.getByText(handbackCopy.loopback.done(client.name), { exact: true });
      await expect(status).toBeVisible();
      await expect(status.locator('[aria-hidden="true"]')).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const visible = await status.evaluate((line) => {
        const column = line.closest('[class*="column"]')!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(line);
        return {
          left: Math.max(0, column.left),
          right: Math.min(innerWidth, column.right),
          top: Math.max(0, column.top),
          bottom: Math.min(innerHeight, column.bottom),
          rects: Array.from(range.getClientRects(), ({ left, right, top, bottom }) => ({
            left,
            right,
            top,
            bottom,
          })),
        };
      });
      expect(visible.rects.length).toBeGreaterThan(0);
      for (const rect of visible.rects) {
        expect(rect.left).toBeGreaterThanOrEqual(visible.left);
        expect(rect.right).toBeLessThanOrEqual(visible.right);
        expect(rect.top).toBeGreaterThanOrEqual(visible.top);
        expect(rect.bottom).toBeLessThanOrEqual(visible.bottom);
      }
    },
  },
  {
    name: "declined-on-this-computer",
    open: async (page, context) => {
      await signedIn(context, "ready");
      await answerApps(context);
      const client = await app("computer");
      await page.goto(authorizeRequest(client).url);
      await page.getByRole("button", { name: consentCopy.notNow }).click();
      await expect(page.getByText(handbackCopy.declined.ledeLoopback(client.name))).toBeVisible();
    },
  },
];

for (const step of STEPS) {
  test(`${step.name} fits and is accessible in both themes`, async ({ page, context }) => {
    const size = test.info().project.name.replace("exomem journey ", "").replace(" ", "-");
    await storeTheme(page, "dark");
    // Settled colours for the contrast check; motion has its own test below.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await step.open(page, context);

    const overflow = await page.evaluate(() => ({
      down: document.documentElement.scrollHeight - window.innerHeight,
      across: document.documentElement.scrollWidth - window.innerWidth,
    }));
    expect(overflow.across).toBe(0);
    const viewport = page.viewportSize()!;
    const checkout = (await page.locator("[data-checkout-panel]").count()) > 0;
    // A desktop shows every step whole, or at least its actions; a phone shows all but the
    // steps in the list above whole.
    const phone = viewport.width < 700;
    if (viewport.height >= 844 && !checkout && !(phone ? TALL_ON_PHONE[step.name] : step.tall))
      expect(overflow.down).toBe(0);
    if (viewport.height >= 844 && !phone && !checkout) {
      for (const action of await page.locator('[class*="actions"]').getByRole("button").all()) {
        const box = (await action.boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      }
    } else {
      const lastControl = page.getByRole("main").getByRole("button").last();
      // Informational states, such as an expired request, have no action to scroll to.
      if (await lastControl.count()) await lastControl.scrollIntoViewIfNeeded();
    }
    // Nothing of the step runs under the wordmark or over the foot, and the title and the foot
    // are whole on the screen: the page hides what overflows its column, so the document's size
    // alone would not show it.
    const main = page.getByRole("main");
    const header = page.locator("header");
    const width = page.viewportSize()!.width;
    const wordmark = (await header.getByRole("img", { name: "Evermatter" }).first().boundingBox())!;
    const title = (await main.getByRole("heading", { level: 1 }).boundingBox())!;
    expect(title.y).toBeGreaterThanOrEqual(wordmark.y + wordmark.height);
    expect(title.x).toBeGreaterThanOrEqual(0);
    expect(title.x + title.width).toBeLessThanOrEqual(width);
    // Every step has the way to the source offer, and it looks like a link.
    const source = main.getByRole("link", { name: sourceCopy.title, exact: true });
    await expect(source).toBeVisible();
    await expect(source).toHaveAttribute("href", /\/source$/);
    await expect(source).toHaveCSS("text-decoration-line", "underline");
    const foot = (await source.boundingBox())!;
    expect(foot.x).toBeGreaterThanOrEqual(0);
    expect(foot.x + foot.width).toBeLessThanOrEqual(width);
    for (const control of await main.getByRole("button").all()) {
      const box = await control.boundingBox();
      if (box) expect(box.y + box.height).toBeLessThanOrEqual(foot.y);
    }
    // Small phones check the fit. Theme checks also run on shorter desktops,
    // including the canonical 1280 × 820 viewport, and phones at 390 × 844.
    if (width < 390 || (test.info().project.use.isMobile && viewport.height < 844)) return;

    for (const theme of ["dark", "light"] as const) {
      // The page's own switch does the same: the step stays where it is.
      await switchTheme(page, theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      expect(await blockingViolations(page), theme).toEqual([]);
      const shots = process.env.JOURNEY_SHOTS;
      // Without the development server's own badge, which is not part of the page.
      if (shots) {
        await page.screenshot({
          path: `${shots}/${step.name}-${size}-${theme}.png`,
          style: "nextjs-portal { display: none !important; }",
        });
      }
    }
  });
}

test("a wide window gets a wider web and no larger page, up behind the header", async ({
  page,
  context,
}) => {
  test.skip(!!test.info().project.use.isMobile, "a phone has no wide window");
  await page.setViewportSize({ width: 2560, height: 1280 });
  await signedIn(context, "ready");
  await page.goto("/exomem/setup");
  const title = page.locator("main h1");
  await expect(title).toHaveCSS("font-size", "38px");
  await expect
    .poll(async () => {
      const parts = await page
        .locator("header [data-field-header]")
        .evaluateAll((all) => all.map((part) => part.getBoundingClientRect().toJSON()));
      return page.locator("[data-node]").evaluateAll((notes, parts) => {
        const seen = notes.filter((note) => !note.hasAttribute("data-away"));
        const shown = seen.map((note) => note.getBoundingClientRect());
        // The light that walks through the web makes its note larger for a moment.
        const still = seen
          .filter((note) => !note.hasAttribute("data-walker"))
          .map((note) => note.getBoundingClientRect());
        const near = (box: DOMRect, part: DOMRect) =>
          box.right > part.left - 20 &&
          box.left < part.right + 20 &&
          box.bottom > part.top - 10 &&
          box.top < part.bottom + 10;
        return {
          // The design's web has 96, for every width.
          more: notes.length > 96,
          behindHeader: shown.some((box) => box.bottom < 88),
          // The largest note of the design is 9 px, and it grows to 1.25 times that.
          large: still.filter((box) => box.width > 11.5).length,
          nearControls: shown.filter((box) => parts.some((part) => near(box, part))).length,
        };
      }, parts);
    })
    .toEqual({ more: true, behindHeader: true, large: 0, nearControls: 0 });
});

test("the connect steps break their titles where the design does", async ({ page, context }) => {
  test.skip(!!test.info().project.use.isMobile, "the phone's titles take two lines by design");
  const lines = () =>
    page.locator("main h1").evaluate((title) => {
      const found = new Map<number, string>();
      const text = document.createTreeWalker(title, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let node = text.nextNode() as Text | null; node; node = text.nextNode() as Text | null)
        for (let at = 0; at < node.length; at += 1) {
          range.setStart(node, at);
          range.setEnd(node, at + 1);
          const top = Math.round(range.getBoundingClientRect().top);
          found.set(top, (found.get(top) ?? "") + node.data[at]);
        }
      return [...found.values()].map((line) => line.replace(/\s+/g, " ").trim());
    });

  // The title is largest from about 1720 px.
  await page.setViewportSize({ width: 1720, height: 1280 });
  await signedIn(context, "ready");
  await page.goto(authorizeRequest(await app("computer")).url);
  await expect.poll(lines).toEqual([consentCopy.title("Claude Code")]);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/exomem/setup");
  await expect.poll(lines).toEqual(["Add Evermatter to", "your assistant"]);
});

test("reduced motion stops the journey's motion", async ({ page, context }) => {
  // The waiting step blinks its live dot; the content fades in on every step.
  await signedIn(context, "ready");
  await stubChatGPTListing(context);
  await page.goto("/exomem/setup");
  await page.getByRole("button", { name: /^ChatGPT/ }).click();
  await heading(page, waitingCopy.title("ChatGPT"));
  await expect.poll(() => runningAnimations(page)).toBeGreaterThan(0);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(() => runningAnimations(page)).toBe(0);
});
