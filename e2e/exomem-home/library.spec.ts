// Library in a real browser: its groups and counts, one kind, one page, Find, and what it says
// while it loads or when a read fails. Every page here is invented.

import { expect, type Page } from "@playwright/test";
import { connectApp, createOwner, setCell, signIn, test } from "./seed";

const SHOTS = process.env.LIBRARY_SHOTS;
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  const where = test.info().project.name.includes("phone") ? "phone" : "pc";
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${SHOTS}/${name}-${where}-${colorScheme}.png`, fullPage: true });
  }
};
const title = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });

const day = (number: number) =>
  new Date(Date.UTC(2026, 9, 28 - Math.floor(number / 3))).toISOString().slice(0, 10);
const id = (number: number) => `lantern.${String(1000 + number)}`;
const insights = Array.from({ length: 31 }, (_, number) => ({
  id: id(number),
  type: "insight",
  title: number === 0 ? "Lanterns last longer on a slow fuse" : `Lantern note ${number}`,
  updated: day(number),
  excerpt: `# Lantern note ${number} ## Claim A paper lantern keeps its light while the wick stays dry.`,
  projects: number < 2 ? ["river-walk"] : [],
}));
const entity = (number: number, name: string, folder: string, kind: string) => ({
  id: id(100 + number),
  type: "entity",
  title: name,
  updated: day(4 + number),
  path: `Notes/Entities/${folder}/${name}.md`,
  entity_type: kind,
});
const LIBRARY = {
  "note-types": {
    counts: "available",
    entries: [
      { key: "insight", label: "Insight", count: 31, attributes: { role: "compiled" } },
      { key: "recipe", label: "Recipe", count: 2, attributes: { role: "compiled" } },
      { key: "experiment", label: "Experiment", count: 0, attributes: { role: "compiled" } },
      { key: "kite-log", label: "Kite log", count: 3, attributes: { role: "compiled" } },
      { key: "profile", label: "Profile", count: 1, attributes: { role: "compiled" } },
      { key: "entity", label: "Entity", count: 3, attributes: { role: "entity" } },
      { key: "source", label: "Source", count: 3, attributes: { role: "source" } },
      { key: "skill", label: "Skill", count: 0 },
    ],
  },
  "entity-types": {
    counts: "available",
    entries: [
      { key: "person", label: "Person", count: 2, attributes: { folder: "People" } },
      { key: "place", label: "Place", count: 1, attributes: { folder: "Places" } },
      { key: "library", label: "Library", count: 0, attributes: { folder: "Libraries" } },
    ],
  },
  map: {
    state: "ready",
    items: [
      { kind: "anchor", anchor_kind: "project", title: "River walk", ref: "project:river-walk" },
      { kind: "topic", title: "Paper craft", ref: "evermatter://map/topic/paper-craft" },
      { kind: "topic", title: "Weather", ref: "evermatter://map/topic/weather" },
    ],
  },
  byTopic: {
    "paper-craft": {
      state: "ready",
      stale: true,
      items: [
        {
          kind: "note",
          title: "Folding a lantern",
          ref: "evermatter://memory/00000000-0000-4000-8000-000000000400",
        },
        {
          kind: "collection",
          title: "Paper stock",
          ref: "evermatter://memory/00000000-0000-4000-8000-000000000401",
        },
      ],
    },
  },
  pages: [
    ...insights,
    entity(0, "Ada Example", "People", "person"),
    entity(1, "Bo Sample", "People", "person"),
    entity(2, "Old Mill", "Places", "place"),
    ...["Kite plan", "Wind table", "Evidence: receipt.pdf"].map((name, number) => ({
      id: id(200 + number),
      type: "source",
      title: name,
      updated: day(number),
      excerpt: "Cut the sail from one sheet and leave a hand's width at the seam.",
      media_type: number === 1 ? "xlsx" : "pdf",
      tags: number === 2 ? ["evidence"] : [],
    })),
    {
      id: id(300),
      type: "profile",
      title: "Workshop profile",
      updated: day(9),
      excerpt: "Short answers, with the measure first.",
    },
  ].sort((a, b) => b.updated.localeCompare(a.updated)),
};
const NOTE = {
  id: id(0),
  title: "Lanterns last longer on a slow fuse",
  body: "# Lanterns last longer on a slow fuse\n\n## Claim\n\nA slow fuse keeps the paper cool. See [the old mill](evermatter://memory/00000000-0000-4000-8000-000000000001).\n\n- Wax the paper\n- Trim the wick",
  frontmatter: { type: "insight", updated: "2026-10-28" },
};

async function open(page: Page, state: Record<string, unknown> = {}) {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await setCell(owner, { library: LIBRARY, viewerNotes: { [id(0)]: NOTE }, ...state });
  await signIn(page.context(), owner);
  return owner;
}

test("shows the parts of a memory with its own counts, and every entry leads somewhere", async ({
  page,
}) => {
  await open(page);
  await page.goto("/exomem/home");
  await page
    .getByRole("navigation", { name: /^(Menu|Pages)$/ })
    .getByRole("link", { name: "Library" })
    .filter({ visible: true })
    .click();
  await expect(title(page, "Library")).toBeFocused();
  for (const group of ["Comes in", "Adds up to", "Guides your apps", "Ties it together"])
    await expect(page.getByRole("heading", { level: 2, name: group })).toBeVisible();
  // 31 insights, 2 recipes and 3 of a kind that this memory added; a profile is no note.
  await expect(page.getByRole("link", { name: /^Notes/ })).toContainText("36");
  await expect(page.getByRole("link", { name: "Insights 31" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Kite logs 3" })).toBeAttached();
  await expect(page.getByRole("link", { name: /^Experiments/ })).toHaveCount(0);
  // The memory counts sources and evidence as one, so neither shows a number.
  await expect(page.getByRole("link", { name: /^Sources/ })).not.toContainText(/\d/);
  await expect(page.getByRole("link", { name: "River walk" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Workshop", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { level: 3, name: "28 October" })).toBeVisible();
  await shot(page, "library");

  const links = await page
    .locator("main a")
    .evaluateAll((all) => [
      ...new Set(all.map((link) => link.getAttribute("href")!.replace(/#.*/, "")).filter(Boolean)),
    ]);
  expect(links.length).toBeGreaterThan(20);
  const answers = await Promise.all(links.map((href) => page.request.get(href)));
  expect(answers.filter((answer) => !answer.ok()).map((answer) => answer.url())).toEqual([]);

  await page.getByRole("button", { name: "How it fits together" }).click();
  await expect(page.getByRole("heading", { level: 3, name: "Tracked" })).toBeVisible();
  await shot(page, "picture");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  ).toBeLessThanOrEqual(0);
});

test("one kind is read to its end, and a page opens and leads back", async ({ page }) => {
  await open(page);
  await page.goto("/exomem/home/library/insight");
  await expect(title(page, "Insights")).toBeVisible();
  await expect(page.getByText("1 to 25 of 31")).toBeVisible();
  await expect(page.getByRole("button", { name: "Previous page" })).toBeDisabled();
  await shot(page, "insights");
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText("26 to 31 of 31")).toBeVisible();
  await expect(page.getByRole("link", { name: /^Lantern note 30/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Next page" })).toBeDisabled();
  // The list begins in view and the keyboard goes on from there.
  const list = page.getByRole("region", { name: "Insights" });
  await expect(list).toBeFocused();
  await expect(list).toBeInViewport();
  // Back from a page of the list leads to the same place in it.
  await page.getByRole("link", { name: /^Lantern note 30/ }).click();
  await expect(page).toHaveURL(/\/page\/lantern\.1030$/);
  await page.goBack();
  await expect(page.getByText("26 to 31 of 31")).toBeVisible();
  await page.getByRole("button", { name: "Previous page" }).click();

  await page.getByRole("link", { name: /^Lanterns last longer/ }).click();
  await expect(page).toHaveURL(/\/exomem\/home\/page\/lantern\.1000$/);
  await expect(title(page, "Lanterns last longer on a slow fuse")).toHaveCount(1);
  await expect(page.getByText("A slow fuse keeps the paper cool.")).toBeVisible();
  await shot(page, "note");
  await page.getByRole("button", { name: "the old mill" }).click();
  await expect(page).toHaveURL(/\/page\/00000000-0000-4000-8000-000000000001$/);
  await expect(page.getByText("This page could not be found in your memory.")).toBeVisible();
  await page.goBack();
  await page.goBack();
  await expect(title(page, "Insights")).toBeVisible();
});

test("a list goes on past the pages that one question gives", async ({ page }) => {
  const pages = Array.from({ length: 170 }, (_, number) => ({
    id: `kettle.${1000 + number}`,
    type: "insight",
    title: `Kettle note ${number}`,
    // Sixty of them on one day, which the end of the first hundred cuts.
    updated: day(number < 60 ? number : Math.max(60, number - 59)),
    excerpt: "",
  }));
  const counted = LIBRARY["note-types"].entries.map((entry) =>
    entry.key === "insight" ? { ...entry, count: 170 } : entry
  );
  await open(page, {
    library: {
      ...LIBRARY,
      "note-types": { counts: "available", entries: counted },
      pages,
    },
  });
  await page.goto("/exomem/home/library/insight");
  await expect(page.getByText("1 to 25 of 170")).toBeVisible();
  const next = page.getByRole("button", { name: "Next page" });
  const shown: string[] = [];
  for (let turns = 0; turns < 12; turns += 1) {
    const titles = page.getByRole("region", { name: "Insights" }).getByText(/^Kettle note \d+/);
    await expect(titles.first()).toHaveText(`Kettle note ${shown.length}`);
    shown.push(...(await titles.allTextContents()));
    if (await next.isDisabled()) break;
    await next.click();
  }
  expect(shown).toEqual(pages.map(({ title }) => title));
  await expect(page.getByText(/to 170 of 170/)).toBeVisible();
});

test("an imported chat is read as text, with its file's details folded away", async ({ page }) => {
  const chat = id(400);
  await open(page, {
    viewerNotes: {
      [chat]: {
        id: chat,
        title: "Kite chat",
        body: [
          "# Kite chat\n",
          "> Copied from `in/kite-chat.md` by Evermatter adoption. The original remains unchanged.\n",
          "## Original Metadata\n",
          "- Original path: `in/kite-chat.md`\n- Bytes: 64\n",
          "## Capture\n",
          "```\n# Kite chat\n\n**You**\n\nWhich tail suits a <small> kite?\n\n<!-- and\n\nA short one.\n```\n",
        ].join("\n"),
        frontmatter: { type: "source", captured: "2026-10-28" },
      },
    },
  });
  await page.goto(`/exomem/home/page/${chat}`);
  await expect(page.getByText("Which tail suits a <small> kite?")).toBeVisible();
  // A remark that never ends would hide everything after it.
  await expect(page.getByText("A short one.")).toBeVisible();
  await expect(page.getByText("copied from a file")).toBeVisible();
  await expect(page.locator("article pre")).toHaveCount(0);
  await expect(page.locator("article strong")).toHaveText("You");
  await expect(page.getByText("in/kite-chat.md")).toBeHidden();
  await page.getByText("About the original file").click();
  await expect(page.getByText("in/kite-chat.md")).toBeVisible();
});

test("a page of a list that fails leaves the way back", async ({ page }) => {
  const owner = await open(page);
  await page.goto("/exomem/home/library/insight");
  await expect(page.getByText("1 to 25 of 31")).toBeVisible();
  await setCell(owner, { library: { ...LIBRARY, pages: null } });
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText("Insights can’t be read right now.")).toBeVisible();
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(page.getByRole("link", { name: /^Lanterns last longer/ })).toBeVisible();

  // The mark of a page goes out of date: a second failure begins the list again.
  await page.getByRole("button", { name: "Next page" }).click();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Insights can’t be read right now.")).toBeVisible();
  await setCell(owner, { library: LIBRARY });
  const read = page.waitForRequest(
    (request) => request.url().endsWith("/library/pages") && !request.postDataJSON().continuation
  );
  await page.getByRole("button", { name: "Try again" }).click();
  await read;
  await expect(page.getByText("1 to 25 of 31")).toBeVisible();
});

test("signing out takes a saved text off the screen", async ({ page }) => {
  await open(page);
  await page.goto("/exomem/home/library/insight");
  await page.getByRole("link", { name: /^Lanterns last longer/ }).click();
  await expect(page.getByText("A slow fuse keeps the paper cool.")).toBeVisible();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByText("A slow fuse keeps the paper cool.")).toHaveCount(0);
});

test("entities and files have a page for each kind", async ({ page }) => {
  await open(page);
  await page.goto("/exomem/home/library/entities");
  await expect(page.getByRole("link", { name: /Old Mill\s*Place/ })).toBeVisible();
  await shot(page, "entities");
  await page.getByRole("link", { name: "People 2" }).click();
  await expect(title(page, "People")).toBeVisible();
  await expect(page.getByRole("link", { name: /Ada Example/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Old Mill/ })).toHaveCount(0);
  // The name of a kind stays in the browser, also over a reload and the way back.
  await expect(page).toHaveURL(/\/library\/entity#person$/);
  await page.getByRole("link", { name: "Places 1" }).click();
  await expect(title(page, "Places")).toBeVisible();
  await expect(page.getByRole("link", { name: /Old Mill/ })).toBeVisible();
  await page.reload();
  await expect(title(page, "Places")).toBeVisible();
  await page.goBack();
  await expect(title(page, "People")).toBeVisible();
  await page.getByRole("link", { name: "Places 1" }).click();
  await page.getByRole("link", { name: /Old Mill/ }).click();
  await expect(page).toHaveURL(/\/page\//);
  await expect(title(page, "Places")).toHaveCount(0);
  // The way back leads over the tab itself, without a reload in between.
  await page.goBack();
  await expect(title(page, "Places")).toBeVisible();
  await page.goBack();
  await expect(title(page, "People")).toBeVisible();
  await page.getByRole("link", { name: "All", exact: true }).click();
  await expect(title(page, "Entities")).toBeVisible();
  // The keyboard and a screen reader go on at the new page's title.
  await expect(title(page, "Entities")).toBeFocused();
  // A list that was read before opens at its top, also from far down the page before it.
  const people = page.getByRole("link", { name: "People 2" });
  await page.addStyleTag({ content: "main { padding-bottom: 2000px }" });
  await page.evaluate(() => window.scrollTo(0, 400));
  await people.evaluate((link: HTMLElement) => link.click());
  await expect(title(page, "People")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.goBack();

  await page.goto("/exomem/home/library/topics");
  await page.getByRole("link", { name: "Paper craft" }).click();
  await expect(title(page, "Paper craft")).toBeVisible();
  await expect(page.getByRole("link", { name: /Folding a lantern/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Paper stock/ })).toBeVisible();
  await expect(page.getByText(/Sources and files are not listed here\./)).toBeVisible();
  await expect(page.getByText(/still sorting what was saved last/)).toBeVisible();
  // The memory does not search inside a topic, so the page offers no Find there.
  await expect(page.getByRole("searchbox")).toHaveCount(0);
  await page.goBack();
  await page.getByRole("link", { name: "Weather" }).click();
  await expect(
    page.getByText("Nothing that your apps wrote is under this topic yet.")
  ).toBeVisible();

  await page.goto("/exomem/home/library/sources");
  await expect(page.getByRole("link", { name: /Kite plan/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /receipt/ })).toHaveCount(0);
  await shot(page, "sources");
  await page.goto("/exomem/home/library/evidence");
  await expect(page.getByRole("link", { name: /receipt\.pdf/ })).toBeVisible();
  await page.goto("/exomem/home/library/files/exe");
  await expect(title(page, "This page isn’t here")).toBeVisible();
  await shot(page, "unknown");
});

test("Find asks on Enter, and the phrase stays out of the address", async ({ page }) => {
  await open(page);
  const calls: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/library/pages")) calls.push(request.postData() ?? "");
  });
  await page.goto("/exomem/home/library");
  await expect(page.getByRole("heading", { level: 2, name: "Newest" })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Lanterns last longer/ })).toBeVisible();
  // The newest pages, the profiles and the skills.
  await expect.poll(() => calls.length).toBe(3);
  const before = calls.length;
  const field = page.getByRole("searchbox", { name: "Find anything saved" });
  await field.fill("old mill");
  // Longer than the pause after which a collection finds.
  await page.waitForTimeout(900);
  expect(calls.length).toBe(before);
  await field.press("Enter");
  await expect(page.getByRole("link", { name: /Old Mill/ })).toBeVisible();
  expect(calls.length).toBe(before + 1);
  expect(page.url()).not.toContain("mill");
  await shot(page, "found");
  await page.getByRole("link", { name: /Old Mill/ }).click();
  await expect(page).toHaveURL(/\/page\//);
  await page.goBack();
  await expect(field).toHaveValue("old mill");
  await expect(page.getByRole("link", { name: /Old Mill/ })).toBeVisible();
  // The history holds no word of it.
  expect(JSON.stringify(await page.evaluate(() => window.history.state))).not.toContain("mill");
  await field.fill("no such phrase");
  await field.press("Enter");
  await expect(page.getByText("Nothing found.")).toBeVisible();
  await field.fill("");
  await expect(page.getByRole("heading", { level: 2, name: "Comes in" })).toBeVisible();
  // What was typed goes with the session, also while the page still stands behind the dialog.
  await field.fill("old mill");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Signed out", exact: true })).toBeVisible();
  await expect(page.locator('input[type="search"]')).toHaveValue("");
});

test("a slow part keeps its place, and says after a second that it is loading", async ({
  page,
}) => {
  const owner = await open(page, { libraryHeld: "entity-types" });
  await page.goto("/exomem/home/library");
  await expect(page.getByRole("link", { name: "Insights 31" })).toBeVisible();
  await expect(page.getByText("Still loading…").first()).toBeVisible();
  const entities = page.getByRole("link", { name: /^Entities/ });
  const stood = await entities.boundingBox();
  await shot(page, "loading");
  await page.emulateMedia({ colorScheme: null });
  await setCell(owner, { libraryHeld: null });
  await expect(page.getByRole("link", { name: "People 2" })).toBeVisible();
  expect(await entities.boundingBox()).toEqual(stood);
});

test("the focus stays at a title while its number comes in", async ({ page }) => {
  const owner = await open(page, { libraryHeld: "note-types" });
  await page.goto("/exomem/home/library");
  await page.getByRole("link", { name: /^Entities/ }).click();
  const heading = title(page, "Entities");
  await expect(heading).toBeFocused();
  const number = heading.locator("xpath=following-sibling::*");
  await expect(number).toHaveCount(0);
  await setCell(owner, { libraryHeld: null });
  await expect(number).toHaveText("3");
  await expect(heading).toBeFocused();
});

test("an empty memory and a failed read are not the same", async ({ page }) => {
  const none = (entries: { count?: number }[]) => entries.map((entry) => ({ ...entry, count: 0 }));
  const owner = await open(page, {
    library: {
      "note-types": { counts: "available", entries: none(LIBRARY["note-types"].entries) },
      "entity-types": { counts: "available", entries: [] },
      map: { state: "ready", items: [] },
      pages: [],
    },
  });
  await page.goto("/exomem/home/library");
  await expect(page.getByRole("heading", { name: "Nothing saved yet" })).toBeVisible();
  await shot(page, "empty");
  await setCell(owner, { library: { ...LIBRARY, "note-types": { error: { code: "BUSY" } } } });
  await page.reload();
  await expect(page.getByText("Your notes can’t be read right now.")).toBeVisible();
  await expect(page.getByText("Nothing saved yet")).toHaveCount(0);
  await setCell(owner, { library: LIBRARY });
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("link", { name: "Insights 31" })).toBeVisible();
  // A page that was deleted is neither: to try again would not bring it back.
  await page.goto("/exomem/home/page/00000000-0000-4000-8000-000000000000");
  await expect(page.getByText("This page could not be found in your memory.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
});

test("Home asks nothing of Library before it is opened", async ({ page }) => {
  await open(page);
  const calls: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/cloud/library/")) calls.push(request.url());
  });
  await page.goto("/exomem/home");
  await expect(title(page, "Your memory is on")).toBeVisible();
  await page.goto("/exomem/home/settings");
  await expect(title(page, "Settings")).toBeVisible();
  await page.waitForTimeout(1000);
  expect(calls).toEqual([]);
});
