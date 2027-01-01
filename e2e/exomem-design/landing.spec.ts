// The Exomem landing at each drawn size (desktop 1440, phones 390 and 375). Accessibility in
// both themes runs for /exomem in foundation.spec.ts, and the address on its way to a real code in
// exomem-journey/flows.spec.ts; this spec covers what a visitor does on the landing itself.

import { expect, test, type Locator, type Page } from "@playwright/test";
import { codeCopy, emailCheckCopy, sentCopy } from "../../src/app/exomem/_journey/copy";
import { runningAnimations } from "./accessibility";

const HEADINGS = [
  "Tell your AI once. It remembers for good.",
  "The same question, with and without",
  "A year of small things, there when you ask",
  "Keep anything. Name it yourself.",
  "What it does for you",
  "It remembers the music you love. And why.",
  "It sees what belongs together",
  "Three steps, then just talk",
  "We run it. You own it.",
  "Grows with you. Stays true.",
];

const starts = (page: Page) => page.getByRole("link", { name: "Start with your email" });

/** Answers a request for an email as the server does, once the returned function has run. */
async function holdSend(page: Page) {
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/evermatter/access/start", async (route) => {
    await answered;
    await route.fulfill({ status: 202, json: { retryAfterSeconds: 60, limitedBy: null } });
  });
  return () => answer();
}

test("every way in leads to the sign-in page, and keeps the address out of its URL", async ({
  page,
}) => {
  await page.goto("/exomem");
  await expect(starts(page).first()).toBeVisible();
  expect(await starts(page).count()).toBe(3);
  for (const link of await starts(page).all())
    await expect(link).toHaveAttribute("href", "/exomem/sign-in");
  await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveAttribute(
    "href",
    "/exomem/sign-in"
  );

  await starts(page).first().click();
  const field = page.getByRole("textbox", { name: "Your email" });
  await expect(field).toBeFocused();
  await field.fill("somebody@example");
  await field.press("Enter");
  await expect(field).toHaveAccessibleDescription(emailCheckCopy.noEnding);
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(field).toBeFocused();
  expect(new URL(page.url()).pathname).toBe("/exomem");

  const requested: string[] = [];
  page.on("request", (request) => requested.push(decodeURIComponent(request.url())));
  const answer = await holdSend(page);
  const header = await page.getByRole("banner").elementHandle();
  await field.fill("somebody@example.test");
  await field.press("Enter");
  // The code step is there before the server has answered, and says no more than is true.
  await expect(page).toHaveURL(/\/exomem\/sign-in$/);
  await expect(page.getByLabel(codeCopy.label)).toBeFocused();
  const said = page.getByRole("status").filter({ hasText: "somebody@example.test" });
  await expect(said).toContainText(sentCopy.sendingTo);
  answer();
  await expect(said).toContainText(sentCopy.sentTo);
  // One movement: the page was changed, and no new one loaded.
  expect(await header!.evaluate((element) => element.isConnected)).toBe(true);
  expect(requested.filter((url) => url.includes("somebody"))).toEqual([]);
  expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain("somebody");
});

test("the line under the email field answers a pause, and its suggestion works by keyboard", async ({
  page,
}) => {
  await page.goto("/exomem");
  await starts(page).first().click();
  const field = page.getByRole("textbox", { name: "Your email" });
  await field.pressSequentially("somebody@example");
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await field.pressSequentially(".con");
  await expect(field).not.toHaveAttribute("aria-invalid");
  const suggestion = page.getByRole("button", { name: "somebody@example.com" });
  await expect(suggestion).toBeVisible();

  // Holds back the first submit, and stays in reach of the keyboard.
  await field.press("Enter");
  await expect(suggestion).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/exomem");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(suggestion).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(field).toHaveValue("somebody@example.com");
  await expect(field).toBeFocused();
  // The line keeps its words while it fades, out of reach and no longer the field's description.
  await expect(field).not.toHaveAttribute("aria-describedby");
  await expect(page.locator("[inert]").filter({ has: suggestion }).first()).toBeAttached();

  // A tap takes it too, and the field stays open.
  await field.fill("somebody@gmial.com");
  await page.getByRole("button", { name: "somebody@gmail.com" }).click();
  await expect(field).toHaveValue("somebody@gmail.com");
  await expect(field).toBeFocused();

  // A double press is held back whole; a later one sends the address as typed.
  await field.fill("else@example.con");
  await field.press("Enter");
  await field.press("Enter");
  await expect(page.getByRole("button", { name: "else@example.com" })).toBeVisible();
  await page.waitForTimeout(700);
  expect(new URL(page.url()).pathname).toBe("/exomem");
  await holdSend(page);
  await field.press("Enter");
  await expect(page).toHaveURL(/\/exomem\/sign-in$/);
  await expect(page.getByTitle("else@example.con")).toBeVisible();
});

test("the phone menu fades as it closes, and is out of reach at once", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) > 820, "phones only");
  await page.goto("/exomem");
  const menu = page.getByRole("button", { name: "Menu" });
  const nav = page.locator("#landing-nav");
  const link = nav.getByRole("link", { name: "Docs" });
  await menu.click();
  await expect(link).toBeVisible();
  const closing = nav.evaluate(
    (element: HTMLElement) =>
      new Promise((resolve) =>
        element.addEventListener("animationstart", ({ animationName }) => {
          if (/close/.test(animationName)) resolve(element.inert);
        })
      )
  );
  // Runs after the listener is there.
  await nav.evaluate(() => undefined);
  await link.focus();
  await page.keyboard.press("Escape");
  expect(await closing).toBe(true);
  await expect(nav).toBeHidden();
  await expect(menu).toBeFocused();

  await page.emulateMedia({ reducedMotion: "reduce" });
  await menu.click();
  await expect(link).toBeVisible();
  // Read in the same turn as the click, so that a fade would still show.
  expect(
    await menu.evaluate(async (button: HTMLElement) => {
      button.click();
      await Promise.resolve();
      return getComputedStyle(document.getElementById("landing-nav")!).display;
    })
  ).toBe("none");
});

test("an unavailable session read keeps a neutral entry link usable", async ({ page }) => {
  await page.route("**/api/evermatter/access/session", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: "{}" })
  );
  await page.goto("/exomem");
  const entries = page.getByRole("link", { name: "Open Evermatter", exact: true });
  await expect(entries).toHaveCount(4);
  for (const entry of await entries.all())
    await expect(entry).toHaveAttribute("href", "/exomem/sign-in");
  await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveCount(0);
  await entries.nth(1).click();
  await expect(page).toHaveURL(/\/exomem\/sign-in$/);
});

test("every link goes to a real place", async ({ page, request }) => {
  await page.goto("/exomem");
  const hrefs = new Set(
    await page
      .locator("a[href]")
      .evaluateAll((links) => links.map((link) => link.getAttribute("href")!))
  );
  expect(hrefs.size).toBeGreaterThan(8);
  for (const href of hrefs) {
    if (href.startsWith("#")) await expect(page.locator(`[id="${href.slice(1)}"]`)).toHaveCount(1);
    else if (href.startsWith("/")) expect((await request.get(href)).status(), href).toBe(200);
    else expect(href).toBe("https://github.com/substrate-systems/evermatter");
  }
});

test("another page opens at its top and Back returns to the place, without a glide", async ({
  page,
}) => {
  /** Where the page stands in each of the first frames after the address changes. */
  const positions = () =>
    page.evaluate(
      () =>
        new Promise<number[]>((resolve) => {
          const from = location.pathname;
          const seen: number[] = [];
          const look = () => {
            if (location.pathname !== from) seen.push(Math.round(scrollY));
            if (seen.length < 20) requestAnimationFrame(look);
            else resolve([...new Set(seen.slice(5))]);
          };
          look();
        })
    );
  await page.goto("/exomem");
  const terms = page.locator("footer").getByRole("link", { name: "Terms", exact: true });
  await terms.scrollIntoViewIfNeeded();
  const left = await page.evaluate(() => Math.round(scrollY));
  expect(left).toBeGreaterThan(1_000);

  const opened = positions();
  await terms.click();
  expect(await opened).toEqual([0]);

  const returned = positions();
  await page.goBack();
  expect(await returned).toEqual([left]);

  // From a place where the top of the new text shows already, which the router takes for the top.
  await page.goForward();
  await expect(page).toHaveURL(/\/terms$/);
  await page.evaluate(() => scrollTo({ top: 40, behavior: "instant" }));
  const home = positions();
  await page.getByRole("banner").getByRole("link", { name: "Evermatter" }).dispatchEvent("click");
  expect(await home).toEqual([0]);
});

/** The page that goes, for as long as it goes. */
const LEAVING = "[aria-hidden] > main";

/** What moves while one page changes to another, from just before the change to its end. */
const change = (page: Page, link: Locator) =>
  link.evaluate(
    (element: HTMLElement, leaving) =>
      new Promise<Record<"goes" | "comes", unknown> & { waits: string }>((resolve) => {
        const motion = (main: Element | null) =>
          main?.getAnimations().map((animation) => {
            const { duration, easing } = animation.effect!.getTiming();
            return { duration, easing, title: main.querySelector("h1")!.textContent!.trim() };
          });
        let goes: unknown;
        let waits = "";
        new MutationObserver((_, watch) => {
          const old = document.querySelector(leaving);
          if (old && !goes) {
            goes = motion(old);
            waits = getComputedStyle(document.querySelector(`main:not(${leaving})`)!).opacity;
          } else if (!old && goes) {
            watch.disconnect();
            // The new page's own movement begins in the same turn.
            resolve({ goes, waits, comes: motion(document.querySelector("main")) });
          }
        }).observe(document.body, { childList: true, subtree: true });
        element.click();
      }),
    LEAVING
  );

test("one page goes before the next one comes, under the same header and points", async ({
  page,
}) => {
  await page.goto("/exomem");
  const header = await page.getByRole("banner").elementHandle();
  const canvas = await page.locator("canvas").first().elementHandle();
  const footer = page.getByRole("contentinfo");
  const goes = { duration: 150, easing: "ease-out" };
  const comes = { duration: 460, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" };

  expect(await change(page, footer.getByRole("link", { name: "Terms", exact: true }))).toEqual({
    goes: [{ ...goes, title: HEADINGS[0] }],
    waits: "0",
    comes: [{ ...comes, title: "Terms" }],
  });
  await expect(page.locator("main")).toHaveCount(1);
  await expect(page.locator("main")).toBeFocused();
  await page.goBack();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(HEADINGS[0]);
  await expect(page.locator("main")).toHaveCount(1);
  expect(await header!.evaluate((element) => element.isConnected)).toBe(true);
  expect(await canvas!.evaluate((element) => element.isConnected)).toBe(true);
});

test("under reduced motion one page takes the place of the other at once", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/exomem");
  // Read in the turn in which the new page is there.
  const swapped = page.evaluate(
    () =>
      new Promise((resolve) =>
        new MutationObserver((_, watch) => {
          if (!location.pathname.endsWith("/terms")) return;
          watch.disconnect();
          resolve([document.querySelectorAll("main").length, document.getAnimations().length]);
        }).observe(document.body, { childList: true, subtree: true })
      )
  );
  await page.getByRole("contentinfo").getByRole("link", { name: "Terms", exact: true }).click();
  expect(await swapped).toEqual([1, 0]);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Terms");
});

test("a second click counts while the first page still goes, and so does Back", async ({
  page,
}) => {
  /** Leaves for Terms, does `then` while the page that is left still goes, and ends when it has gone. */
  const leaveAnd = (then: "Privacy" | "back") =>
    page.evaluate(
      ([leaving, then]) =>
        new Promise<void>((resolve) => {
          const link = (root: ParentNode, name: string) =>
            [...root.querySelectorAll<HTMLElement>("footer a")].find(
              ({ textContent }) => textContent!.trim() === name
            )!;
          new MutationObserver((_, watch) => {
            const old = document.querySelector(leaving);
            if (!old) return;
            watch.disconnect();
            // Held, so that a slow machine does not end it first.
            // An entrance of the page itself can still be there, before the fade.
            const fade = old.getAnimations().at(-1)!;
            fade.pause();
            setTimeout(() => {
              if (then === "back") history.back();
              else link(old.parentElement!, then).click();
              fade.addEventListener("finish", () => resolve());
              fade.play();
            }, 100);
          }).observe(document.body, { childList: true, subtree: true });
          link(document, "Terms").click();
        }),
      [LEAVING, then] as const
    );
  const title = page.locator(`main:not(${LEAVING}) h1`);
  await page.goto("/exomem");
  const header = await page.getByRole("banner").elementHandle();
  await leaveAnd("Privacy");
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(title).toHaveText("Privacy");
  // The same document: a link that the browser opened by itself would load a new one.
  expect(await header!.evaluate((element) => element.isConnected)).toBe(true);
  await page.goBack();
  await expect(title).toHaveText("Terms");
  await page.goBack();
  await expect(title).toHaveText(HEADINGS[0]);

  // The way back has ended, so that the next page to leave is the landing.
  await expect(page.locator("main")).toHaveCount(1);

  await leaveAnd("back");
  await expect(page).toHaveURL(/\/exomem$/);
  await expect(title).toHaveText(HEADINGS[0]);
  await expect(page.locator("main")).toHaveCount(1);
  await expect(page.locator("main")).toHaveCSS("opacity", "1");
});

test("a link to a part of another page opens there, and the keyboard goes on from there", async ({
  page,
}) => {
  await page.goto("/exomem/docs");
  const banner = page.getByRole("banner");
  const menu = banner.getByRole("button", { name: "Menu" });
  if (await menu.isVisible()) await menu.press("Enter");
  await banner.getByRole("link", { name: "Your data", exact: true }).press("Enter");
  const part = page.locator("#yours");
  await expect(part).toBeFocused();
  await expect(part.getByRole("heading").first()).toBeInViewport();
  // The browser would ring the whole part after a key.
  await expect(part).toHaveCSS("outline-style", "none");
  await expect(part).toHaveCSS("box-shadow", "none");
});

test("links to the parts of the page before this one land on the part that says the same", async ({
  page,
}) => {
  for (const [id, heading] of [
    ["how-it-works", "What it does for you"],
    ["lp-true", "What it does for you"],
    ["lp-viewer", "It sees what belongs together"],
    ["lp-doors", "Three steps, then just talk"],
    ["lp-cloud", "We run it. You own it."],
    ["lp-proof", "Rather run it yourself?"],
  ]) {
    await page.goto(`/exomem?from=${id}#${id}`);
    await expect(page.getByRole("heading", { name: heading })).toBeInViewport();
  }
});

test("fits the screen without sideways scrolling", async ({ page }) => {
  await page.goto("/exomem");
  for (const width of [390, 820, 1440, 2560]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow, `${width} px`).toBe(0);
  }
});

test("no chat is cut off, and the year shows, in a small window", async ({ page }) => {
  await page.goto("/exomem");
  // Phones upright with their browser bars, phones on their side, 200% zoom, short PC windows.
  for (const [width, height] of [
    [320, 568],
    [360, 560],
    [375, 553],
    [390, 664],
    [412, 701],
    [667, 375],
    [844, 390],
    [720, 450],
    [960, 600],
    [1280, 600],
    [1920, 700],
  ]) {
    await page.setViewportSize({ width, height });
    const cut = await page.locator("#talk article:not(:last-child)").evaluateAll((chats) =>
      chats.map((chat) => {
        const said = chat.children[1] as HTMLElement;
        const answer = said.lastElementChild as HTMLElement;
        const below = answer.offsetTop + answer.offsetHeight - said.offsetTop - said.offsetHeight;
        return Math.max(0, below);
      })
    );
    expect(cut, `${width} × ${height}`).toEqual(cut.map(() => 0));
    if (height < 500) {
      await expect(page.locator("#talk").getByText("9 June").last()).toBeVisible();
      // Reached from below, as after a link to a later part of the page.
      await page.goto(`/exomem?height=${height}#start`);
      const example = page.locator("#year [data-example]");
      await expect(example).toHaveCSS("opacity", "1");
      await expect(example).toContainText("I locked myself out!");
      await page.goto("/exomem");
    }
  }
});

test("holds still under reduced motion and still reads", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/exomem");
  for (const name of HEADINGS) {
    const heading = page.getByRole("heading", { name });
    await heading.scrollIntoViewIfNeeded();
    await expect(heading).toBeInViewport();
    expect(await runningAnimations(page), name).toBe(0);
  }
});

test("the drawings answer the keyboard", async ({ page }) => {
  // Without motion, so that a state is there as soon as its key is pressed.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/exomem");

  const own = page.getByRole("textbox", { name: /^Try it/ });
  await own.focus();
  await page.keyboard.type("The hall lamp is from Ljus and Form");
  await page.keyboard.press("Enter");
  const chat = page.locator("#talk");
  await expect(chat.getByText("“The hall lamp is from Ljus and Form”")).toBeVisible();

  await page.getByRole("button", { name: "Paint" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#twice").getByText("Tikkurila F497.").first()).toBeVisible();

  const year = page.getByRole("slider");
  await year.focus();
  await page.keyboard.press("End");
  await expect(year).toHaveAttribute("aria-valuetext", /^25 November/);

  const levels = page.getByRole("radiogroup", { name: "You decide how much" });
  await levels.getByRole("radio", { name: "Balanced" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(levels.getByRole("radio", { name: "Maximal" })).toBeChecked();
  await expect(levels.getByRole("radio", { name: "Maximal" })).toBeFocused();
  await expect(page.getByText(/^Checks before every real question/).first()).toBeVisible();
});

test("without JavaScript every word is there and the ways in still work", async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
  const page = await context.newPage();
  await page.goto("/exomem");
  expect(await page.getByRole("heading", { level: 1 }).count()).toBe(1);
  const headings = await page.getByRole("heading").allInnerTexts();
  const found = headings.map((text) => text.replace(/\s+/g, " ").trim());
  expect(found.filter((text) => HEADINGS.includes(text))).toEqual(HEADINGS);
  // Words that the page otherwise shows one at a time, or only in a drawing.
  for (const text of [
    "Which beans do I order again?",
    "Tikkurila F497. You still have two litres on the cellar shelf.",
    "The quiet beach is behind the mill.",
    "Checks before every real question. Saves every step, and tells you.",
    "They fitted the boiler. Call them first.",
  ])
    await expect(page.getByText(text).first()).toBeVisible();
  await page.getByRole("link", { name: "Open Evermatter" }).first().click();
  await expect(page).toHaveURL(/\/exomem\/sign-in$/);
  await context.close();
});

test("a phone gives each footer link a row of 40 px to tap", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) >= 700, "phones only");
  await page.goto("/exomem");
  const links = page.getByRole("navigation", { name: "Evermatter pages" }).getByRole("link");
  await expect(links).toHaveCount(5);
  for (const link of await links.all())
    expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(40);
});

test("the preview of what the product does not do yet is not served", async ({ request }) => {
  expect((await request.get("/exomem/landing-preview")).status()).toBe(404);
});
