// Collections and Plans in a real browser: a list, a table, a chart, one row, a download, and a
// plan through time. Every collection here is invented.

import { readFile } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { notFoundCopy } from "../../src/app/exomem/_journey/copy";
import { FIRST_VIEW, writeView } from "../../src/app/exomem/home/collection-view";
import { EXOMEM_SIGN_IN_EVENT_KEY } from "../../src/lib/exomem-hosted/hosted-browser";
import type { FakeCollection } from "./fake-collections";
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
const id = (kind: number, number: number) =>
  `${String(kind).padStart(8, "0")}-0000-4000-8000-${String(number).padStart(12, "0")}`;
const day = (from: number) => new Date(Date.now() + from * 86_400_000).toISOString().slice(0, 10);

const MAKERS = ["Ada Example", "Bo Sample", "Old Mill workshop"];
const KITES: FakeCollection = {
  id: id(1, 1),
  title: "Kites",
  folder: "Workshop",
  key: ["name"],
  fields: {
    name: { type: "string" },
    maker: { type: "string" },
    state: { type: "enum" },
    flown_on: { type: "date" },
    price: { type: "number" },
    sail_colours: { type: "array" },
  },
  rows: Array.from({ length: 64 }, (_, number) => ({
    id: id(2, number),
    name: number === 0 ? "=Red dragon" : `Kite ${number}`,
    maker: MAKERS[number % 3],
    state: number % 4 === 0 ? "sold" : "in_use",
    ...(number % 8 !== 7 && {
      flown_on: new Date(Date.UTC(2025, number % 14, 1 + (number % 27))).toISOString().slice(0, 10),
    }),
    price: 10 + number,
    sail_colours: ["red", "white"],
  })),
};
const BOOKS: FakeCollection = {
  id: id(1, 2),
  title: "Books lent out",
  inFiles: true,
  fields: { title: { type: "string" }, given_on: { type: "date" }, shelf: { type: "string" } },
  rows: Array.from({ length: 5 }, (_, number) => ({
    id: id(3, number),
    title: `Book ${number}`,
    given_on: "2026-02-03",
    shelf: number < 3 ? "Hall" : "Attic",
  })),
};
const EMPTY: FakeCollection = {
  id: id(1, 3),
  title: "Seeds",
  fields: { name: { type: "string" } },
  rows: [],
};
const item = (number: number, name: string, values: Record<string, unknown>) => ({
  id: id(4, number),
  title: name,
  kind: "outcome",
  commitment: "committed",
  horizon: "month",
  lifecycle: "active",
  priority: "none",
  health: "unknown",
  status: "planned",
  ...values,
});
const FESTIVAL: FakeCollection = {
  id: id(1, 4),
  title: "Kite festival",
  plan: true,
  fields: Object.fromEntries(
    ["title", "status", "priority", "health", "kind", "horizon", "commitment", "parent"]
      .map((name) => [name, { type: "string" }])
      .concat([
        ["window_start", { type: "date" }],
        ["window_end", { type: "date" }],
        ["due", { type: "date" }],
        ["lifecycle", { type: "string" }],
      ])
  ),
  rows: [
    item(0, "Run the festival", { priority: "critical" }),
    item(1, "Ask the town for the field", {
      status: "completed",
      window_end: day(-20),
      parent: "Run the festival",
    }),
    item(2, "Sew the big tail", { status: "active", window_end: day(-3) }),
    item(3, "Print the posters", {
      status: "active",
      window_start: day(-2),
      window_end: day(5),
      parent: "Run the festival",
    }),
    item(4, "Hang the lanterns", { window_start: day(12), window_end: day(14) }),
    item(5, "A kite for the youngest", { status: "candidate" }),
    item(6, "Borrow the long ladder", { status: "completed", lifecycle: "archived", due: day(-9) }),
    item(7, "Kite workshop", { kind: "area", status: "" }),
  ],
};
/** What the server answers in several parts, or not at all: long texts, one huge row, a link. */
const LETTERS: FakeCollection = {
  id: id(1, 5),
  title: "Letters",
  longText: ["text"],
  fields: {
    subject: { type: "string" },
    id: { type: "string" },
    sent_at: { type: "datetime" },
    from: { type: "link" },
    kind: { type: "enum" },
    text: { type: "string" },
  },
  rows: Array.from({ length: 30 }, (_, number) => ({
    id: id(5, number),
    subject: `Letter ${number}`,
    sent_at: `2026-02-${String(number + 1)
      .padStart(2, "0")
      .replace("29", "28")
      .replace("30", "28")}T10:00:00${number < 4 ? "" : "+02:00"}`,
    from: number % 2 ? "[[Ada Example]]" : "[[Bo Sample]]",
    kind: number % 3 ? "thanks" : "question",
    text: `${number === 3 ? "A very long letter 🪁. ".repeat(3000) : "Dear reader, ".repeat(150)}The end.`,
  })),
};
const ALL = [KITES, BOOKS, EMPTY, FESTIVAL, LETTERS];

/** Words that begin with one number, two dates with times, and amounts in two currencies. */
const SAMPLES: FakeCollection = {
  id: id(1, 6),
  title: "Paint samples",
  unlisted: true,
  fields: {
    name: { type: "string" },
    amount: { type: "enum" },
    mixed_at: { type: "datetime" },
    ordered_at: { type: "datetime" },
    price: { type: "number" },
    currency: { type: "string" },
  },
  rows: Array.from({ length: 8 }, (_, number) => ({
    id: id(6, number),
    name: `Sample ${number}`,
    amount: number < 5 ? "5 mg" : "5 ml",
    // The last second of a month, and once a time without its zone.
    mixed_at: `2026-03-${number < 4 ? "31T23:59:59" : "02T10:00:00"}${number === 7 ? "" : "Z"}`,
    ordered_at: `2026-0${number % 2 ? 1 : 2}-31T23:59:59Z`.replace("02-31", "02-28"),
    price: 0.125 * (number + 1),
    currency: number < 6 ? "EUR" : "GBP",
  })),
};

async function open(page: Page, collections = ALL) {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await setCell(owner, { collections });
  await signIn(page.context(), owner);
  return owner;
}
const at = (of: string, collection: FakeCollection) => `/exomem/home/${of}/${collection.id}`;

test("the collections stand by folder with the memory's own numbers, and each opens", async ({
  page,
}) => {
  await open(page);
  await page.goto("/exomem/home/collections");
  await expect(title(page, "Collections")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Workshop" })).toBeVisible();
  const kites = page.getByRole("link", { name: /^Kites 64 items/ });
  await expect(kites).toBeVisible();
  await expect(kites.locator("i").first()).toBeVisible();
  await expect(page.getByRole("link", { name: /^Seeds 0 items/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Kite festival/ })).toHaveCount(0);
  await shot(page, "collections");
  await page.getByRole("link", { name: /^Seeds/ }).click();
  await expect(title(page, "Seeds")).toBeVisible();
  await expect(page.getByText("Nothing is saved here yet.")).toBeVisible();
});

test("a table sorts, pages and filters in the memory, and the view has an address", async ({
  page,
}) => {
  await open(page);
  const addresses: string[] = [];
  page.on("request", (request) => addresses.push(request.url()));
  await page.goto(at("collections", KITES));
  await expect(title(page, "Kites")).toBeVisible();
  const rows = page.getByRole("row");
  await expect(rows).toHaveCount(26);
  await expect(page.getByText("1 to 25 of 64")).toBeVisible();
  // Nobody chose an order, so the newest day comes first and says so.
  await expect(page.getByRole("columnheader", { name: /^Flown on/ })).toHaveAttribute(
    "aria-sort",
    "descending"
  );
  await expect(rows.nth(1)).toContainText("Kite 41");
  // A day at the right of its column ran into the word at the left of the next one.
  const gaps = await rows.nth(1).evaluate((row) => {
    const cells = [...row.children].map((cell) => cell.getBoundingClientRect());
    const shown = cells.filter(({ width }) => width > 0);
    return shown.slice(1).map(({ left }, place) => left - shown[place].right);
  });
  expect(gaps.length).toBeGreaterThan(1);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(12);
  await shot(page, "table");

  await page.getByRole("button", { name: "Name", exact: true }).click();
  await page.getByRole("button", { name: /^Name/ }).click();
  await expect(rows.nth(1)).toContainText("Kite 63");
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText("26 to 50 of 64")).toBeVisible();

  const find = page.getByRole("searchbox", { name: "Find by name" });
  // Nobody has to press Enter, and the field keeps the keyboard for the next letter.
  await find.pressSequentially("kite 6");
  await expect(page.getByText("5 items").first()).toBeVisible();
  await expect(find).toBeFocused();
  await expect(page.getByRole("button", { name: /Remove the filter: Name has/ })).toBeVisible();
  await expect(page).toHaveURL(/#.*kite/);
  await page.reload();
  await expect(rows).toHaveCount(6);
  await expect(find).toHaveValue("kite 6");

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByLabel("Column").selectOption("state");
  await expect(page.getByRole("combobox", { name: "Is" }).locator("option")).toHaveText([
    "In use",
    "Sold",
  ]);
  await page.getByLabel("Column").selectOption("maker");
  await page.getByRole("combobox", { name: "Is" }).selectOption("Bo Sample");
  await page.getByRole("button", { name: "Add filter" }).click();
  await expect(page.getByRole("button", { name: /Maker is Bo Sample/ })).toBeVisible();
  await expect(rows).toHaveCount(2);
  await page.goBack();
  await expect(rows).toHaveCount(6);
  await page.getByRole("button", { name: /Remove the filter/ }).click();
  await expect(rows).toHaveCount(26);
  expect(addresses.filter((address) => /kite(%20|\+| )6|Sample/i.test(address))).toEqual([]);
});

test("a row opens with all that it holds, and leads on and back", async ({ page }) => {
  await open(page);
  await page.goto(`${at("collections", KITES)}#sort=name`);
  await page.getByRole("link", { name: "Kite 24" }).click();
  await expect(title(page, "Kite 24")).toBeVisible();
  await expect(page.getByText("25 of 64")).toBeVisible();
  await expect(page.getByText("red, white")).toBeVisible();
  await shot(page, "row");
  // Past the end of the table's page, the next one is read.
  await page.getByRole("button", { name: "Next item" }).click();
  await expect(title(page, "Kite 25")).toBeVisible();
  await expect(page.getByText("26 of 64")).toBeVisible();
  await page.getByRole("link", { name: "In use" }).click();
  await expect(title(page, "Kites")).toBeVisible();
  await expect(page.getByText("48 items").first()).toBeVisible();
  await page.goBack();
  await expect(title(page, "Kite 25")).toBeVisible();
  await page.goto(`${at("collections", KITES)}/${id(9, 9)}`);
  await expect(page.getByText("This item could not be found in your memory.")).toBeVisible();
});

test("a chart gives the memory's numbers, and a bar leads to its rows", async ({ page }) => {
  await open(page);
  await page.goto(at("collections", KITES));
  await page.getByRole("button", { name: "Chart", exact: true }).click();
  const group = page.getByLabel("How to group it");
  await group.selectOption("maker");
  await expect(page.getByRole("button", { name: /^Old Mill workshop: 21\./ })).toBeVisible();
  await shot(page, "chart-ranked");
  await page.getByRole("button", { name: /^Line\. Needs a date/ }).click({ force: true });
  await expect(page.getByText("Line: needs a date.")).toBeVisible();

  await page.getByLabel("What to count").selectOption("avg:price");
  await group.selectOption("state");
  await expect(page.getByRole("button", { name: /^Sold: 40\./ })).toBeVisible();
  await page.getByLabel("What to count").selectOption("count");
  await group.selectOption("flown_on");
  await expect(page.getByRole("button", { name: /^Feb 2025: 4\./ })).toBeVisible();
  await expect(
    page.getByText("8 items have no day in “Flown on”, so they are not drawn.")
  ).toBeVisible();
  await expect(page.getByText("Line: needs a date.")).toBeHidden();
  await shot(page, "chart-months");
  await page.getByRole("button", { name: "Line", exact: true }).click();
  await expect(page.getByRole("button", { name: /^Number of items, Jan 2025 to/ })).toBeVisible();
  await shot(page, "chart-line");
  await page.getByRole("button", { name: "Bars", exact: true }).click();
  await page.getByRole("button", { name: /^Feb 2025: 4\./ }).click();
  await expect(page.getByText("4 items").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "February 2025", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Later" }).click();
  await expect(page.getByRole("button", { name: "March 2025", exact: true })).toBeVisible();
});

test("a collection in files says what it cannot count", async ({ page }) => {
  await open(page);
  await page.goto(`${at("collections", BOOKS)}#as=chart&by=shelf`);
  await expect(page.getByRole("button", { name: /^Hall: 3\./ })).toBeVisible();
  await page.getByLabel("How to group it").selectOption("given_on");
  await expect(page.getByText(/can count these items by a name/)).toBeVisible();
});

test("a file holds exactly the items in view, and no formula", async ({ page }) => {
  await open(page);
  await page.goto(at("collections", KITES));
  await page.getByRole("button", { name: "Export" }).click();
  await expect(page.getByText("64 items, with every column.")).toBeVisible();
  const arrives = page.waitForEvent("download");
  await page.getByRole("button", { name: "For a spreadsheet (CSV)" }).click();
  const file = await arrives;
  expect(file.suggestedFilename()).toBe("Kites.csv");
  const lines = (await readFile(await file.path(), "utf8")).trim().split("\r\n");
  expect(lines).toHaveLength(65);
  expect(
    lines.filter((line) => line.startsWith(`"'=Red dragon","Ada Example","sold",`))
  ).toHaveLength(1);
});

// Catches a bar or a filter that lists other rows than it names.
test("a bar leads to the rows that it counts, and amounts wait for one currency", async ({
  page,
}) => {
  await open(page, [SAMPLES]);
  const count = page.getByRole("region", { name: "Items" }).getByRole("status").first();
  await page.goto(`${at("collections", SAMPLES)}#as=chart&by=amount`);
  await page.getByRole("button", { name: /^5 mg: 5\./ }).click();
  await expect(count).toHaveText("5 items");

  // The days of one date stay in force when a bar chooses the days of another.
  const days = encodeURIComponent(JSON.stringify(["ordered_at", "2026-01-01", "2026-01-31"]));
  await page.goto("about:blank");
  await page.goto(`${at("collections", SAMPLES)}#days=${days}`);
  await expect(count).toHaveText("4 items");
  await page.goto("about:blank");
  await page.goto(`${at("collections", SAMPLES)}#as=chart&by=mixed_at`);
  await expect(
    page.getByText(/1 item has no day in “Mixed at”, so it is not drawn\. A time/)
  ).toBeVisible();
  await page.getByRole("button", { name: /^Mar 2026: 7\./ }).click();
  await expect(count).toHaveText("8 items");
  await expect(page.getByText(/The table goes by the day that is written/)).toBeVisible();

  // The server lists no values of a text here, so Filter asks for the currencies itself.
  await page.goto("about:blank");
  await page.goto(`${at("collections", SAMPLES)}#as=chart&by=`);
  await expect(page.getByText("Amounts wait for one currency. Choose it in Filter.")).toBeVisible();
  await expect(page.getByLabel("What to count").locator("option")).toHaveCount(1);
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByLabel("Column").selectOption("currency");
  await page.getByRole("combobox", { name: "Is" }).selectOption("GBP");
  await page.getByRole("button", { name: "Add filter" }).click();
  await page.getByLabel("What to count").selectOption("min:price");
  await expect(page.getByText("0.875", { exact: true }).first()).toBeVisible();
});

// Catches a list that shows another choice than the one in force.
test("a sum stays in its list where only names can be counted, and leads back", async ({
  page,
}) => {
  await open(page, [SAMPLES]);
  const words = writeView({
    ...FIRST_VIEW,
    as: "chart",
    by: "amount",
    measure: { op: "sum", field: "price" },
    filters: [{ field: "currency", op: "eq", value: "EUR" }],
    days: { field: "ordered_at", from: "2026-01-01", to: "2026-01-31" },
  });
  await page.goto(`${at("collections", SAMPLES)}#${words}`);
  const counted = page.getByLabel("What to count");
  await expect(counted).toHaveValue("sum:price");
  await counted.selectOption("count");
  await expect(page.getByRole("button", { name: /^5 mg: 2\./ })).toBeVisible();
  // The keyboard goes on where the chip was.
  await page.getByRole("button", { name: /^Remove the filter/ }).press("Enter");
  await expect(page.getByRole("button", { name: /^Remove the filter/ })).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("DIV");
});

test("a finger on the line first shows a step, and then opens it", async ({ page, hasTouch }) => {
  test.skip(!hasTouch, "a mouse shows the step before it presses");
  await open(page);
  await page.goto(`${at("collections", KITES)}#as=chart&by=flown_on&step=day`);
  const line = page.getByRole("button", { name: /^Number of items, 1 Jan 2025 to/ });
  await line.scrollIntoViewIfNeeded();
  const box = (await line.boundingBox())!;
  const tap = () => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await tap();
  await expect(page.getByText(/Tap again to open$/)).toBeVisible();
  await tap();
  await expect(line).toHaveCount(0);
  expect(page.url()).toContain("as=table");
});

test("the columns stay open while they are chosen, and sorting keeps the keyboard's place", async ({
  page,
}) => {
  await open(page);
  await page.goto(at("collections", KITES));
  await expect(page.getByText("1 to 25 of 64")).toBeVisible();
  await page.getByRole("button", { name: "Columns" }).click();
  await page.getByRole("checkbox", { name: "Price" }).uncheck();
  await page.getByRole("checkbox", { name: "Maker" }).uncheck();
  await expect(page.getByRole("columnheader")).toHaveText(["Name", "State", "Flown on ↓"]);
  await page.getByRole("checkbox", { name: "State" }).uncheck();
  await page.getByRole("checkbox", { name: "Flown on" }).uncheck();
  await expect(page.getByRole("columnheader")).toHaveText(["Name"]);
  await page.getByRole("checkbox", { name: "State" }).check();
  await page.getByRole("checkbox", { name: "Flown on" }).check();
  await expect(page.getByRole("columnheader")).toHaveText(["Name", "State", "Flown on ↓"]);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Name", exact: true }).press("Enter");
  await expect(page.getByRole("row").nth(1)).toContainText("=Red dragon");
  await expect(page.getByRole("button", { name: /^Name/ })).toBeFocused();
});

test("a narrow phone shows a number whole beside two long heads", async ({ page }) => {
  const costs: FakeCollection = {
    id: id(1, 9),
    title: "Kite repairs",
    fields: {
      name: { type: "string" },
      occurred_on: { type: "date" },
      price: { type: "number", unit: "euro" },
    },
    rows: [{ id: id(9, 1), name: "New sail and lines", occurred_on: "2026-12-27", price: 312 }],
  };
  await open(page, [costs]);
  await page.goto(at("collections", costs));
  const price = page.getByRole("cell", { name: "312", exact: true });
  await expect(price).toBeVisible();
  for (const width of [375, 360, 320]) {
    await page.setViewportSize({ width, height: 760 });
    const room = await page.getByRole("table").evaluate((table) => {
      const row = table.querySelector("tbody tr")!;
      const cells = [...row.querySelectorAll("th, td")].filter((cell) => cell.clientWidth > 0);
      return {
        beyond: table.scrollWidth - table.clientWidth,
        cut: cells.filter((cell) => cell.scrollWidth > cell.clientWidth).map((c) => c.textContent),
        shown: cells.length,
      };
    });
    expect(room, `${width} px`).toEqual({ beyond: 0, cut: [], shown: 3 });
  }
});

test("a table begins again when the collection changes between two pages", async ({ page }) => {
  const owner = await open(page);
  await page.goto(at("collections", KITES));
  await expect(page.getByText("1 to 25 of 64")).toBeVisible();
  await setCell(owner, {
    collections: [{ ...KITES, version: 1, rows: KITES.rows.slice(1) }, BOOKS, EMPTY, FESTIVAL],
  });
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText(/The collection changed, so the table began again\./)).toBeVisible();
  await expect(page.getByText("1 to 25 of 63")).toBeVisible();
});

test("each plan says what comes next, and opens as a line through time", async ({ page }) => {
  await open(page);
  await page.goto("/exomem/home/plans");
  await expect(title(page, "Plans")).toBeVisible();
  const festival = page.getByRole("link", { name: /Kite festival Late Sew the big tail/ });
  await expect(festival).toBeVisible();
  await shot(page, "plans");
  await festival.click();
  await expect(title(page, "Kite festival")).toBeVisible();
  await expect(
    page.getByText("2 done, 1 under way, 1 late, 2 to come, 1 idea, 1 area")
  ).toBeVisible();
  await expect(page.getByRole("link", { name: /Sew the big tail 3 days late/ })).toBeVisible();
  await expect(page.getByText("Ask the town for the field")).toHaveCount(0);
  await page.getByRole("button", { name: /^Done 2/ }).click();
  await expect(page.getByText("Ask the town for the field")).toBeVisible();
  // It was finished and put away, and still is a part of its plan.
  await expect(page.getByText("Borrow the long ladder")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: /^Areas 1/ })).toBeVisible();
  await shot(page, "plan");
  await page.getByRole("button", { name: "By goal" }).click();
  await expect(page.getByText("1 of 2 done")).toBeVisible();

  await page.getByRole("button", { name: "Timeline" }).click();
  await expect(page.getByText("3 items without a date")).toBeVisible();
  await expect(page.getByText("Today", { exact: true })).toBeVisible();
  await shot(page, "timeline");
  await page.getByRole("button", { name: "Board" }).click();
  await expect(page.getByRole("heading", { level: 2, name: /^Active 2/ })).toBeVisible();
  await shot(page, "board");
  await page.getByRole("button", { name: "Table" }).click();
  await expect(page.getByRole("row")).toHaveCount(9);
  await page.getByRole("link", { name: "Hang the lanterns" }).click();
  await expect(title(page, "Hang the lanterns")).toBeVisible();
});

test("a collection that is gone, and a read that fails, are told apart", async ({ page }) => {
  const owner = await open(page);
  await page.goto(`/exomem/home/collections/${id(1, 99)}`);
  await expect(page.getByText("This collection could not be found in your memory.")).toBeVisible();
  await setCell(owner, { collections: null as never });
  await page.goto(at("collections", KITES));
  await expect(page.getByText("This collection can’t be read right now.")).toBeVisible();
  await setCell(owner, { collections: ALL });
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(title(page, "Kites")).toBeVisible();
  await page.goto("/exomem/home/collections/not-an-id");
  await expect(page.getByRole("heading", { level: 1, name: notFoundCopy.title })).toBeVisible();
});

test("words behind the # show only on a plan that the memory has, and go with the account", async ({
  page,
  context,
}) => {
  await open(page);
  const chip = page.getByRole("button", { name: /^Remove the filter/ });
  const filters = [{ field: "status", op: "eq" as const, value: "active" }];
  const words = `#${writeView({ ...FIRST_VIEW, filters })}`;
  await page.goto(`/exomem/home/plans/${id(1, 99)}${words}`);
  await expect(page.getByText("This plan could not be found in your memory.")).toBeVisible();
  await expect(chip).toHaveCount(0);
  await page.goto(at("plans", FESTIVAL) + words);
  await expect(chip).toBeVisible();

  const other = await createOwner();
  const secondTab = await context.newPage();
  await secondTab.goto("/exomem/privacy");
  await signIn(context, other);
  await secondTab.evaluate(
    (key) => localStorage.setItem(key, String(Date.now())),
    EXOMEM_SIGN_IN_EVENT_KEY
  );
  await expect.poll(() => new URL(page.url()).hash).toBe("");
  await expect(chip).toHaveCount(0);
});

test("large rows are whole in the table, on their page and in a file", async ({ page }) => {
  await open(page);
  await page.goto(at("collections", LETTERS));
  // A page of large rows is shorter, and the next one goes on exactly where it ended.
  const where = page.getByText(/^\d+ to \d+ of 30$/);
  let before = 0;
  const lengths: number[] = [];
  while (before < 30) {
    await expect(where).toHaveText(new RegExp(`^${before + 1} to `));
    before = Number(/to (\d+)/.exec((await where.textContent())!)![1]);
    lengths.push(before);
    if (before < 30) await page.getByRole("button", { name: "Next page" }).click();
  }
  expect(lengths.length).toBeGreaterThan(1);
  await page.getByRole("button", { name: "Export" }).click();
  const arrives = page.waitForEvent("download");
  await page.getByRole("button", { name: "For a program (JSON)" }).click();
  const file = JSON.parse(await readFile(await (await arrives).path(), "utf8"));
  expect(file).toHaveLength(30);
  expect(file.every(({ text }: { text: string }) => text.endsWith("The end."))).toBe(true);
  expect(Object.keys(file[0])).toEqual(["subject", "sent_at", "from", "kind", "text"]);
  await page.goto(`${at("collections", LETTERS)}/${LETTERS.rows[3].id}`);
  await expect(title(page, "Letter 3")).toBeVisible();
  await expect(page.getByText(/The end\.$/)).toBeVisible();
  // A chart of the rows behind a link: the typed question does not take it, the plain one does.
  await page.getByRole("link", { name: "Ada Example" }).click();
  await expect(page.getByText("15 items").first()).toBeVisible();
  await page.getByRole("button", { name: "Chart", exact: true }).click();
  await expect(page.getByRole("button", { name: /^Thanks: 10\./ })).toBeVisible();
  await page.getByRole("button", { name: /Remove the filter/ }).click();
  await page.getByLabel("How to group it").selectOption("sent_at");
  await expect(page.getByRole("button", { name: /^Feb 2026: 26\./ })).toBeVisible();
  await expect(
    page.getByText(/4 items have no day in “Sent at”, so they are not drawn\. A time without/)
  ).toBeVisible();
});

test("a filter that the collection does not have says so, and leads back to all", async ({
  page,
}) => {
  await open(page);
  await page.goto(`${at("collections", KITES)}#sort=gone`);
  await page.getByRole("button", { name: "Show all items" }).click();
  await expect(page.getByText("1 to 25 of 64")).toBeVisible();
});

test("a very large collection still counts, and a too slow order leads back", async ({ page }) => {
  await open(page, [{ ...KITES, slow: true }]);
  await page.goto(at("collections", KITES));
  await expect(page.getByText("1 to 25 of 64")).toBeVisible();
  await expect(page.locator("th[aria-sort]")).toHaveCount(0);
  await page.getByRole("button", { name: "Name", exact: true }).click();
  await expect(page.getByText(/needs too long for this order or these filters/)).toBeVisible();
  await page.getByRole("button", { name: "Show all items" }).click();
  await expect(page.getByText("1 to 25 of 64")).toBeVisible();
  await page.getByLabel("Find by name").fill("Kite 1");
  await page.getByLabel("Find by name").press("Enter");
  await page.getByRole("button", { name: "Chart", exact: true }).click();
  await page.getByLabel("How to group it").selectOption("maker");
  await expect(page.getByRole("button", { name: /^Ada Example: \d+\./ })).toBeVisible();
  await expect(page.getByText(/needs too long/)).toHaveCount(0);
});
