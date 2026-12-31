// The public pages for reading: Docs, Privacy, Terms, Support and Benchmarks. What they say is
// covered by the tests beside them; this spec covers what only a browser can show.

import { expect, test, type Locator, type Page } from "@playwright/test";
import { COMMANDS } from "../../src/app/exomem/(site)/docs/commands";
import { CONTACT } from "../../src/lib/exomem/contact";
import { blockingViolations, runningAnimations, storeTheme } from "./accessibility";

const PAGES = ["docs", "privacy", "terms", "support", "benchmarks"];
const ADDRESS = `${CONTACT.name}@${CONTACT.host}`;

const contents = (page: Page) => page.getByRole("navigation", { name: "Contents" });
const apps = (page: Page) => page.getByRole("list", { name: "Your app" });
const section = (page: Page, name: string) =>
  page.locator("section", { has: page.getByRole("heading", { name, exact: true }) });

for (const name of PAGES) {
  test(`${name}: the code of the page holds no email address`, async ({ request }) => {
    const html = await (await request.get(`/exomem/${name}`)).text();
    expect(html.match(/[\w.+-]+(@|%40|&#64;|\\u0040)[\w-]+\.[a-z]{2,}/gi) ?? []).toEqual([]);
  });

  for (const theme of ["light", "dark"] as const)
    test(`${name}: accessible in ${theme}, and never wider than the window`, async ({ page }) => {
      await storeTheme(page, theme);
      const drawn = page.viewportSize()!;
      // 820 px is where the list of contents leaves the side of the text.
      for (const size of [{ ...drawn, width: 820 }, drawn]) {
        await page.setViewportSize(size);
        await page.goto(`/exomem/${name}`);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        expect(over).toBeLessThanOrEqual(0);
      }
      expect(await blockingViolations(page)).toEqual([]);
    });
}

test("the email address is a link for a person, and readable without scripts", async ({
  page,
  browser,
}) => {
  await page.goto("/exomem/terms");
  await expect(page.getByRole("link", { name: ADDRESS }).first()).toHaveAttribute(
    "href",
    `mailto:${ADDRESS}`
  );
  await page.goto("/exomem/support");
  await expect(page.getByRole("link", { name: "Write an email" })).toHaveAttribute(
    "href",
    `mailto:${ADDRESS}`
  );

  const context = await browser.newContext({ javaScriptEnabled: false });
  const bare = await context.newPage();
  await bare.goto(page.url());
  expect(await bare.locator("main").innerText()).toContain(ADDRESS);
  await expect(bare.getByText("Write an email")).toBeHidden();
  await context.close();
});

test("docs shows the steps for the chosen app", async ({ page }) => {
  await page.goto("/exomem/docs");
  const claude = section(page, "Connect Claude");
  const chatgpt = section(page, "Connect ChatGPT");
  await expect(chatgpt).toBeHidden();
  await apps(page)
    .getByRole("link", { name: /ChatGPT/ })
    .click();
  await expect(chatgpt).toBeVisible();
  await expect(claude).toBeHidden();
  await expect(page).toHaveURL(/#connect-chatgpt$/);

  await page.goto("/exomem/docs#connect-claude-code");
  await expect(section(page, "Connect Claude Code")).toBeInViewport();
});

test("the keyboard reaches the docs search, app steps and contents", async ({ page, isMobile }) => {
  await page.goto("/exomem/docs");
  const stops = await page.locator("a, button, input").count();
  async function tabTo(target: Locator, key = "Tab") {
    for (let i = 0; i < stops; i++) {
      await page.keyboard.press(key);
      if (await target.evaluate((element) => element.matches(":focus"))) break;
    }
    await expect(target).toBeFocused();
  }

  await tabTo(page.getByRole("searchbox", { name: "Find in docs" }));
  await tabTo(apps(page).getByRole("link", { name: /ChatGPT/ }));
  await page.keyboard.press("Enter");
  await expect(section(page, "Connect ChatGPT")).toBeVisible();
  await expect(section(page, "Connect Claude")).toBeHidden();

  // The phone layout has no list of contents.
  if (isMobile) return;
  await tabTo(contents(page).getByRole("link", { name: "Delete your Evermatter" }), "Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#delete$/);
  await expect(page.locator("#delete")).toBeInViewport();
});

test("a link to a search result keeps its app chosen when the search ends", async ({ page }) => {
  await page.goto("/exomem/docs");
  await apps(page)
    .getByRole("link", { name: /ChatGPT/ })
    .click();
  await expect(page.locator("#connect-chatgpt")).toBeVisible();
  const search = page.getByRole("searchbox", { name: "Find in docs" });
  await search.fill("remote mcp");
  const another = section(page, "Connect another app");
  await expect(another).toBeVisible();
  await page.evaluate(() => (location.hash = "#connect-another-app"));
  await expect(apps(page).getByRole("link", { name: "Another app" })).toHaveAttribute(
    "aria-current",
    "true"
  );
  await expect(search).toHaveValue("remote mcp");
  await search.clear();
  await expect(another).toBeVisible();
  await expect(page.locator("#connect-chatgpt")).toBeHidden();
});

test("a person who selects a command by hand gets it as one line", async ({ page }) => {
  await page.goto("/exomem/docs#connect-codex");
  const command = section(page, "Connect Codex").locator("[data-line] code").first();
  await expect(command).toBeVisible();
  const [selected, lines] = await command.evaluate((element) => {
    getSelection()?.selectAllChildren(element);
    return [getSelection()?.toString().trim(), element.children.length];
  });
  expect(lines).toBe(3);
  expect(selected).toBe(COMMANDS.codex);
});

test("the docs search reads the page's own text", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/exomem/docs");
  const search = page.getByRole("searchbox", { name: "Find in docs" });
  await search.fill("takeout");
  await expect(section(page, "Bring your exports")).toBeVisible();
  await expect(page.locator("main section[id]:visible")).toHaveCount(1);
  await expect(page.getByRole("status").filter({ hasText: "1 section found" })).toBeVisible();
  // The page writes curly quotes; a keyboard types straight ones.
  await search.fill('"add custom connector"');
  await expect(section(page, "Connect Claude")).toBeVisible();

  // A person in trouble writes fast, and the page writes "does not".
  await search.fill("it doesnt work");
  await expect(section(page, "When it does not work")).toBeVisible();

  // A link to a section outside the results ends the search.
  await search.fill("takeout");
  await page.evaluate(() => (location.hash = "#delete"));
  await expect(search).toHaveValue("");
  await expect(page.locator("#delete")).toBeInViewport();

  await search.fill("nothing says this");
  await expect(page.getByRole("status").filter({ hasText: "Nothing in the docs" })).toBeVisible();

  // An app and the list of contents both end the search.
  await apps(page).getByRole("link", { name: "Another app" }).click();
  await expect(search).toHaveValue("");
  await expect(section(page, "Connect another app")).toBeVisible();
  await search.fill("takeout");
  await contents(page).getByRole("link", { name: "Connect ChatGPT" }).click();
  await expect(search).toHaveValue("");
  await expect(section(page, "Connect ChatGPT")).toBeInViewport();
});

test("a link in the list of contents glides to its section, and Back does not", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  /** How many places the page passes on its way, and that it came to rest. */
  const places = async (move: () => Promise<unknown>) => {
    const seen = page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const passed = new Set<number>();
          let rest = 0;
          let last = scrollY;
          const look = () => {
            rest = passed.size && scrollY === last ? rest + 1 : 0;
            if (scrollY !== last) passed.add((last = scrollY));
            if (rest < 15) requestAnimationFrame(look);
            else resolve(passed.size);
          };
          look();
        })
    );
    await move();
    return seen;
  };
  await page.goto("/exomem/terms");
  const link = contents(page).getByRole("link").last();
  expect(await places(() => link.click())).toBeGreaterThan(5);
  expect(await places(() => page.goBack())).toBe(1);

  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await places(() => link.click())).toBe(1);
});

// The browser's own jump leaves an entry in the history that the router does not know.
test("Back leads to the page again after a press in its contents", async ({ page, isMobile }) => {
  test.skip(isMobile, "The phone layout has no list of contents.");
  await page.goto("/exomem/privacy");
  const title = page.getByRole("heading", { level: 1 });
  await contents(page).getByRole("link").nth(3).click();
  await expect(page).toHaveURL(/\/privacy#/);
  await page.getByRole("contentinfo").getByRole("link", { name: "Terms", exact: true }).click();
  await expect(title).toHaveText("Terms");
  await page.goBack();
  await expect(title).toHaveText("Privacy");
});

// An endless movement that nobody sees still costs a phone its battery.
test("nothing moves on a page that is being read", async ({ page }) => {
  await page.goto("/exomem/terms");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect.poll(() => runningAnimations(page)).toBe(0);
});

test("docs shows every section without scripts", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("/exomem/docs");
  const names = ["Claude", "Claude Code", "ChatGPT", "Codex", "Antigravity", "Grok Build"];
  for (const name of [...names, "another app"])
    await expect(section(page, `Connect ${name}`)).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Find in docs" })).toBeHidden();
  await context.close();
});
