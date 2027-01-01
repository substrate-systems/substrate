import assert from "node:assert/strict";
import { it } from "node:test";
import {
  asFilters,
  chosen,
  type CollectionView,
  columnsOf,
  currenciesOf,
  type Field,
  FIRST_VIEW,
  firstChart,
  firstGroup,
  groupable,
  MOST_FILTERS,
  nameOf,
  orderOf,
  isCurrency,
  needsCurrency,
  readView,
  stepEnd,
  timeline,
  unfit,
  withFilters,
  writeView,
} from "../collection-view";

const field = (name: string, type: string, values: string[] | null = null): Field => ({
  name,
  type,
  unit: null,
  description: null,
  values,
});
const named = (length: number, label = "Kite") =>
  Array.from({ length }, (_, number) => ({ label: `${label} ${number}` }));

it("an address gives back the view that it was written from", () => {
  const view: CollectionView = {
    as: "chart",
    filters: [
      { field: "maker", op: "icontains", value: "a&b = “c”" },
      { field: "price", op: "gte", value: 3 },
      { field: "sold", op: "missing" },
    ],
    days: { field: "flown_on", from: "2026-02-01" },
    sort: { field: "price", descending: true },
    columns: ["price", "odd, name"],
    size: 100,
    by: null,
    step: "year",
    measure: { op: "sum", field: "price:eur" },
    chart: "line",
  };
  assert.deepEqual(readView(writeView(view)), view);
  assert.equal(writeView(FIRST_VIEW), "");
  assert.deepEqual(readView(""), FIRST_VIEW);
});

it("a table opens with the newest day first, else by name, until a person chooses", () => {
  const about = { fields: [field("title", "string"), field("flown_at", "datetime")], key: [] };
  const first = { field: "flown_at", descending: true };
  const byName = { field: "title", descending: false };
  assert.deepEqual(orderOf(about, "collections", {}), first);
  const wide = {
    fields: ["title", "author", "maker"]
      .map((name) => field(name, "string"))
      .concat(about.fields[1]),
    key: [],
  };
  const columns = (of: "collections" | "plans", chosen: string[] | null = null) =>
    columnsOf(wide, of, chosen).map(({ name }) => name);
  assert.deepEqual(columns("collections"), ["title", "flown_at", "author", "maker"]);
  assert.deepEqual(columns("collections", ["author", "flown_at"]), ["title", "author", "flown_at"]);
  const weights = { fields: [field("weighed_on", "date"), field("kilos", "number")], key: [] };
  assert.deepEqual(columnsOf(weights, "collections", null), weights.fields);
  assert.deepEqual(columns("plans"), ["title", "author", "maker", "flown_at"]);
  // The days of a plan's items are not one day on which something happened.
  assert.deepEqual(orderOf(about, "plans", {}), byName);
  assert.deepEqual(
    orderOf({ ...about, fields: about.fields.slice(0, 1) }, "collections", {}),
    byName
  );
  assert.equal(orderOf({ fields: [field("x", "number")], key: [] }, "collections", {}), null);
  assert.deepEqual(orderOf(about, "collections", { sort: byName }), byName);
  // "Show all items" leads to no order at all, and a reload keeps that.
  const none = readView(writeView({ ...FIRST_VIEW, sort: null }));
  assert.equal(orderOf(about, "collections", none), null);
});

it("what an address says wrongly is left out", () => {
  const wrong =
    'as=everything&where=["a","regex","x"]&where=nonsense&where=["a","eq",{"x":1}]&days=["d","2026-13-01","2026-02-30"]&size=5000&of=median:a&columns={}';
  assert.deepEqual(readView(wrong), { ...FIRST_VIEW, days: { field: "d" } });
});

it("a collection with unknown fields gets a name and a few columns", () => {
  const fields = [
    field("when", "date"),
    field("parts", "array"),
    field("maker", "string"),
    ...["a", "b", "c", "d", "e"].map((name) => field(name, "number")),
  ];
  assert.equal(nameOf({ fields, key: ["when", "maker"] })?.name, "maker");
  assert.equal(nameOf({ fields: [field("x", "number")], key: [] })?.name, "x");
  const about = { fields, key: ["when", "maker"] };
  assert.deepEqual(
    columnsOf(about, "collections", null).map(({ name }) => name),
    ["maker", "when", "a", "b", "c", "d"]
  );
  assert.deepEqual(
    columnsOf(about, "collections", ["parts"]).map(({ name }) => name),
    ["maker", "parts"]
  );
  assert.deepEqual(columnsOf({ fields: [], key: [] }, "collections", null), []);
});

it("the first group is a field with a few values, then a date, then nothing", () => {
  const date = field("when", "date");
  // The name itself also has few values in a small collection, and each is its own group.
  const title = field("title", "string", ["Red", "Blue"]);
  const first = (...fields: ReturnType<typeof field>[]) => firstGroup({ fields, key: [] });
  assert.equal(first(title, date, field("state", "string", ["kept", "sold"])), "state");
  assert.equal(first(title, field("state", "string"), date), "when");
  assert.equal(first(title, field("note", "string")), null);
});

it("the first chart follows from what it groups by, and the others say why they do not fit", () => {
  const maker = field("maker", "string");
  const when = field("when", "date");
  assert.equal(firstChart(null, []), "number");
  assert.equal(firstChart(maker, named(7)), "bars");
  assert.equal(firstChart(maker, named(8)), "ranked");
  assert.equal(firstChart(maker, named(2, "A name that is long")), "ranked");
  assert.equal(firstChart(when, named(60)), "bars");
  assert.equal(firstChart(when, named(61)), "line");
  assert.equal(unfit("line", maker, named(2)), "Needs a date");
  assert.equal(unfit("bars", maker, named(8)), "Too many bars");
  assert.equal(unfit("number", maker, []), "Needs no group");
});

it("steps in time have no holes, and years are their months added up", () => {
  const month = (value: string | null, rows: number, measured: number | null = rows) => ({
    value,
    rows,
    measured,
  });
  const groups = [month("2026-02-01", 2), month("2025-11-01", 1), month(null, 4), month("soon", 1)];
  const monthly = timeline(groups, "month", { op: "count" });
  assert.deepEqual(
    monthly!.map(({ key, rows }) => [key, rows]),
    [
      ["2025-11-01", 1],
      ["2025-12-01", 0],
      ["2026-01-01", 0],
      ["2026-02-01", 2],
    ]
  );
  const highest = { op: "max", field: "price" } as const;
  assert.deepEqual(
    timeline([month("2026-02-01", 2, 9), month("2026-03-01", 1, 4)], "year", highest),
    [{ key: "2026-01-01", rows: 3, measured: 9 }]
  );
  assert.equal(stepEnd("2024-02-01", "month"), "2024-02-29");
  // One wrong year does not draw thousands of empty days, and says so instead of leaving them out.
  const days = (from: string) =>
    timeline([month(from, 1), month("2026-01-01", 1)], "day", { op: "count" });
  assert.equal(days("0201-01-01"), null);
  assert.equal(days("2016-01-01")!.length, 3654);
});

it("no column beside the name is a choice, and an address keeps it", () => {
  const view = { ...FIRST_VIEW, columns: [] };
  assert.deepEqual(readView(writeView(view)).columns, []);
  assert.equal(readView("").columns, null);
});

it("knows a currency by its name or its codes, and an amount by its own currency", () => {
  for (const name of [
    "currency",
    "fare_currency",
    "currency_code",
    "priceCurrency",
    "currencyCode",
  ])
    assert.equal(isCurrency(field(name, "string")), true, name);
  assert.equal(isCurrency(field("paid_in", "string", ["EUR", "GBP"])), true);
  for (const [name, type, values] of [
    ["currency_rate", "number", null],
    ["concurrency", "string", null],
    ["maker", "string", ["EUR", "Ada"]],
    ["kind", "string", ["pen", "cup"]],
  ] as const)
    assert.equal(isCurrency(field(name, type, values && [...values])), false, name);
  const fields = ["fare_currency", "feeCurrency"].map((name) => field(name, "string"));
  const names = (amount: string) =>
    currenciesOf(field(amount, "number"), fields).map(({ name }) => name);
  assert.deepEqual(names("fare"), ["fare_currency"]);
  assert.deepEqual(names("fee"), ["feeCurrency"]);
  assert.deepEqual(names("total"), ["fare_currency", "feeCurrency"]);
});

it("a sum over several currencies waits for one of them", () => {
  const currency = field("currency", "enum", ["EUR", "GBP"]);
  // Two are EUR and none, as well as EUR and GBP; one is also a collection that names none at all.
  for (const [kinds, waits] of [
    [null, true],
    [2, true],
    [1, false],
    [0, false],
  ] as const)
    assert.equal(needsCurrency(currency, kinds, []), waits, String(kinds));
  assert.equal(needsCurrency(currency, 2, [{ field: "currency", op: "eq", value: "EUR" }]), false);
  assert.equal(needsCurrency(undefined, null, []), false);
});

// Catches a bar that leads to other rows than it counted.
it("a bar's filters are kept whole, or the bar leads nowhere", () => {
  const maker = (value: string) => ({ field: "maker", op: "eq", value }) as const;
  const many = Array.from({ length: MOST_FILTERS }, (_, number) => maker(String(number)));
  assert.deepEqual(withFilters([maker("a")], [maker("a"), maker("b")]), [maker("a"), maker("b")]);
  assert.equal(withFilters(many, [maker("one more")]), null);
  assert.equal(withFilters(many, [maker("3")])?.length, MOST_FILTERS);
  assert.equal(withFilters([], [maker("x".repeat(513))]), null);
  assert.equal(groupable(field("maker.town", "string")), false);
  // The days of one field stay in force as filters when a bar chooses the days of another.
  const ordered = asFilters({ field: "ordered_at", from: "2026-01-01", to: "2026-01-31" });
  const view = { ...FIRST_VIEW, filters: ordered };
  assert.deepEqual(chosen(view, [field("ordered_at", "datetime")]).filters, [
    { field: "ordered_at", op: "gte", value: "2026-01-01" },
    { field: "ordered_at", op: "lt", value: "2026-02-01" },
  ]);
  assert.deepEqual(chosen(view, [field("ordered_at", "date")]).filters, ordered);
});
