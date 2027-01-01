import type {
  CollectionFields,
  CollectionGroups,
  CollectionRows,
} from "@/lib/exomem-hosted/cloud-collections";
import { productHref } from "@/lib/exomem/product-href";
import { readable } from "./library-kinds";

export type Field = CollectionFields["fields"][number];
export type Row = CollectionRows["rows"][number];

/** What a row holds in a field. A field may be named like a part of every object ("constructor"). */
export const valueIn = ({ values }: Pick<Row, "values">, name: string): unknown =>
  Object.hasOwn(values, name) ? values[name] : undefined;
export type Group = CollectionGroups["groups"][number];
export type Filter =
  | { field: string; op: "eq" | "icontains" | "gte" | "lte"; value: string | number | boolean }
  | { field: string; op: "missing" };
export type Step = "day" | "week" | "month" | "year";
export type Measure = { op: "count" } | { op: "sum" | "avg" | "min" | "max"; field: string };
export type ChartKind = "number" | "bars" | "ranked" | "line";
export const PAGE_SIZES = [25, 50, 100, 200] as const;
/** As many filters, and as long a text in one, as the read of rows takes. */
export const MOST_FILTERS = 16;
export const LONGEST = 512;

export type Sort = { field: string; descending: boolean };

/** How a person looks at one collection. It stands behind the "#" of the address. */
export type CollectionView = {
  as: "table" | "chart" | "plan" | "timeline" | "board" | null;
  filters: Filter[];
  days: { field: string; from?: string; to?: string } | null;
  /** Null is the order of the memory, undefined is the collection's own first choice. */
  sort?: Sort | null;
  columns: string[] | null;
  size: (typeof PAGE_SIZES)[number];
  /** What a chart groups by: null is nothing, undefined is the collection's own first choice. */
  by?: string | null;
  step: Step | null;
  measure: Measure;
  chart: ChartKind | null;
};
export const FIRST_VIEW: CollectionView = {
  as: null,
  filters: [],
  days: null,
  columns: null,
  size: 25,
  step: null,
  measure: { op: "count" },
  chart: null,
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A day of the calendar: 30 February has the form of one, and JavaScript makes it 2 March. */
export const isDay = (day: string): boolean =>
  DAY.test(day) && !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().startsWith(day);
/** One that has a day after it in the same form. */
const isRealDay = (day: string) => isDay(day) && day < "9999";
const oneOf = <T extends string>(value: string | null, of: readonly T[]): T | null =>
  of.find((each) => each === value) ?? null;

export function writeView(view: CollectionView): string {
  const params = new URLSearchParams();
  if (view.as) params.set("as", view.as);
  for (const filter of view.filters)
    params.append(
      "where",
      JSON.stringify(
        filter.op === "missing"
          ? [filter.field, "missing"]
          : [filter.field, filter.op, filter.value]
      )
    );
  if (view.days)
    params.set("days", JSON.stringify([view.days.field, view.days.from ?? "", view.days.to ?? ""]));
  if (view.sort !== undefined)
    params.set("sort", view.sort ? `${view.sort.descending ? "-" : ""}${view.sort.field}` : "");
  if (view.columns) params.set("columns", JSON.stringify(view.columns));
  if (view.size !== 25) params.set("size", String(view.size));
  if (view.by !== undefined) params.set("by", view.by ?? "");
  if (view.step) params.set("step", view.step);
  if (view.measure.op !== "count") params.set("of", `${view.measure.op}:${view.measure.field}`);
  if (view.chart) params.set("chart", view.chart);
  return params.toString();
}

const list = (text: string | null): unknown[] => {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};

/** An address is the reader's own input: whatever it does not say rightly is left out. */
export function readView(hash: string): CollectionView {
  const params = new URLSearchParams(hash);
  const filters = params
    .getAll("where")
    .slice(0, MOST_FILTERS)
    .flatMap((text): Filter[] => {
      const [field, op, value] = list(text);
      if (typeof field !== "string" || !field) return [];
      if (op === "missing") return [{ field, op }];
      const known = oneOf(String(op), ["eq", "icontains", "gte", "lte"]);
      return known &&
        (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
        ? [{ field, op: known, value }]
        : [];
    });
  const [on, from, to] = list(params.get("days")).map(String);
  const sort = params.get("sort");
  const columns = list(params.get("columns")).filter((name) => typeof name === "string");
  const [op, ...rest] = (params.get("of") ?? "").split(":");
  const measured = oneOf(op, ["sum", "avg", "min", "max"]);
  return {
    as: oneOf(params.get("as"), ["table", "chart", "plan", "timeline", "board"]),
    filters,
    days: on
      ? {
          field: on,
          ...(from && isRealDay(from) && { from }),
          ...(to && isRealDay(to) && { to }),
        }
      : null,
    ...(sort !== null && {
      sort: sort ? { field: sort.replace(/^-/, ""), descending: sort.startsWith("-") } : null,
    }),
    // An empty list is a choice too: the name alone.
    columns: columns.length > 0 || params.get("columns") === "[]" ? columns : null,
    size: PAGE_SIZES.find((size) => String(size) === params.get("size")) ?? 25,
    ...(params.has("by") && { by: params.get("by") || null }),
    step: oneOf(params.get("step"), ["day", "week", "month", "year"]),
    measure:
      measured && rest.length > 0 ? { op: measured, field: rest.join(":") } : { op: "count" },
    chart: oneOf(params.get("chart"), ["number", "bars", "ranked", "line"]),
  };
}

/** The memory names a collection, a plan and a row by such an id. */
export const isId = (id: string): boolean =>
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

const home = (place: string) => productHref(`/exomem/home/${place}`);
export const collectionsHref = (): string => home("collections");
export const plansHref = (): string => home("plans");
export const collectionHref = (of: "collections" | "plans", id: string, view = ""): string =>
  `${home(`${of}/${id}`)}${view && `#${view}`}`;

/** "flown_at" reads "Flown at". */
export const fieldWord = (name: string): string => readable(name);

export const isTimed = (field?: Field): boolean => field?.type === "datetime";
export const isDate = (field?: Field): boolean => field?.type === "date" || isTimed(field);
export const isNumber = (field?: Field): boolean =>
  field?.type === "number" || field?.type === "integer";
const isText = (field?: Field): boolean => field?.type === "string" || field?.type === "link";

/** The field that names a row: the first text of its natural key, a title, or the first text. */
export function nameOf({ fields, key }: Pick<CollectionFields, "fields" | "key">): Field | null {
  const at = (name: string) => fields.find((field) => field.name === name);
  return (
    ["title", "name"].map(at).find(isText) ??
    key.map(at).find(isText) ??
    fields.find(isText) ??
    fields[0] ??
    null
  );
}

/** The day that a collection is in order of. The days of a plan's items are not one such day. */
const dayOf = ({ fields }: Pick<CollectionFields, "fields">, of: "collections" | "plans") =>
  of === "collections" ? fields.find(isDate) : undefined;

/**
 * The columns that a table opens with: the name, its day, which also a phone then shows, and as
 * many others as fit on one line.
 */
export function columnsOf(
  about: Pick<CollectionFields, "fields" | "key">,
  of: "collections" | "plans",
  chosen: string[] | null
): Field[] {
  const name = nameOf(about);
  const day = chosen ? undefined : dayOf(about, of);
  const rest = [
    ...(day && day !== name ? [day] : []),
    ...about.fields.filter((field) => field !== name && field !== day),
  ];
  const others = chosen
    ? rest.filter((field) => chosen.includes(field.name))
    : rest.filter(({ type }) => type !== "array" && type !== "object").slice(0, 5);
  return name ? [name, ...others] : others;
}

/** The order of a table: the newest day first, or the names from A, until a person chooses. */
export function orderOf(
  about: Pick<CollectionFields, "fields" | "key">,
  of: "collections" | "plans",
  { sort }: Pick<CollectionView, "sort">
): Sort | null {
  if (sort !== undefined) return sort;
  const day = dayOf(about, of);
  if (day) return { field: day.name, descending: true };
  const name = nameOf(about);
  return name && isText(name) ? { field: name.name, descending: false } : null;
}

/** What a chart can group by. The memory reads a name with a dot as a field behind a link. */
export const groupable = (field: Field): boolean =>
  !field.name.includes(".") &&
  (["string", "link", "enum", "boolean", "integer"].includes(field.type) || isDate(field));

/** The first group: a field that holds a few values and is not the name, else a date, else nothing. */
export function firstGroup(about: Pick<CollectionFields, "fields" | "key">): string | null {
  const name = nameOf(about);
  const fields = about.fields.filter((field) => field !== name);
  const few = fields.find(
    (field) => (field.type === "enum" || field.type === "string") && (field.values?.length ?? 0) > 1
  );
  return (few ?? fields.find(({ type }) => type === "enum") ?? fields.find(isDate))?.name ?? null;
}

/** The words of a field's name: "priceCurrency" and "price_currency" are "price" and "currency". */
const partsOf = (name: string): string[] =>
  name
    .replace(/(\p{Ll}|\d)(?=\p{Lu})/gu, "$1 ")
    .toLowerCase()
    .split(/[^\p{L}\d]+/u)
    .filter(Boolean);
/** What a currency's name can end with, as in "currency_code". */
const ENDS = ["code", "iso", "id", "name", "symbol", "unit"];
/** The name without its word for a currency, or null where it has none at its end. */
function beforeCurrency(name: string): string | null {
  const parts = partsOf(name);
  if (parts.length > 1 && ENDS.includes(parts.at(-1)!)) parts.pop();
  return ["currency", "ccy"].includes(parts.pop() ?? "") ? parts.join(" ") : null;
}
let codes: Set<string> | undefined;
const isCode = (value: string) =>
  (codes ??= new Set(Intl.supportedValuesOf("currency"))).has(value);

/**
 * A text that names a currency, by its name or because it holds nothing but currency codes. Words in
 * small letters are no codes: "pen" and "cup" would hold back every sum.
 */
export const isCurrency = (field?: Field): field is Field =>
  field !== undefined &&
  (isText(field) || field.type === "enum") &&
  (beforeCurrency(field.name) !== null ||
    Boolean(field.values?.length && field.values.every(isCode)));

/** The currencies of an amount: its own ("fee_currency" of "fee"), or else every one there is. */
export function currenciesOf(amount: Field, fields: readonly Field[]): Field[] {
  const all = fields.filter((field) => isCurrency(field));
  const name = partsOf(amount.name).join(" ");
  const own = all.filter((field) => beforeCurrency(field.name) === name);
  return own.length > 0 ? own : all;
}

/**
 * Amounts of several currencies cannot be added or compared, so one is chosen first. `kinds` is how
 * many the collection holds, with "none" as one of them, or null where Home does not know it.
 */
export const needsCurrency = (
  currency: Field | undefined,
  kinds: number | null,
  filters: readonly Filter[]
): boolean =>
  currency !== undefined &&
  (kinds === null || kinds > 1) &&
  !filters.some(({ field, op }) => field === currency.name && op === "eq");

/** The filters with more of them, or null where the read of rows would not take them all. */
export function withFilters(held: readonly Filter[], more: readonly Filter[]): Filter[] | null {
  const words = held.map((filter) => JSON.stringify(filter));
  const all = [...held, ...more.filter((filter) => !words.includes(JSON.stringify(filter)))];
  const fits = all.every(
    (filter) => !("value" in filter) || String(filter.value).length <= LONGEST
  );
  return fits && all.length <= MOST_FILTERS ? all : null;
}

const LONG = 14;
const STEPS = 60;

/** Why a chart does not fit what it would show, or null where it does. */
export function unfit(
  kind: ChartKind,
  by: Field | null,
  groups: readonly { label: string }[]
): string | null {
  if (kind === "number") return by ? "Needs no group" : null;
  if (!by) return "Needs a group";
  if (isDate(by)) {
    if (kind === "ranked") return "Dates have an order of their own";
    return kind === "bars" && groups.length > STEPS ? "Too many steps for bars" : null;
  }
  if (kind === "line") return "Needs a date";
  if (kind === "ranked") return null;
  if (groups.length > 7) return "Too many bars";
  return groups.some(({ label }) => label.length > LONG) ? "The names are too long" : null;
}

export function firstChart(by: Field | null, groups: readonly { label: string }[]): ChartKind {
  return (["number", "bars", "line", "ranked"] as const).find(
    (kind) => unfit(kind, by, groups) === null
  )!;
}

const at = (day: string) => Date.parse(`${day}T00:00:00Z`);
const dayText = (time: number) => new Date(time).toISOString().slice(0, 10);

/** The first day of the step after this one. */
export function nextStep(day: string, step: Step): string {
  const date = new Date(at(day));
  if (step === "day") return dayText(at(day) + 86_400_000);
  if (step === "week") return dayText(at(day) + 7 * 86_400_000);
  if (step === "month") date.setUTCMonth(date.getUTCMonth() + 1);
  else date.setUTCFullYear(date.getUTCFullYear() + 1);
  return date.toISOString().slice(0, 10);
}

/** The last day of the step that begins on this one. */
export const stepEnd = (day: string, step: Step): string =>
  dayText(at(nextStep(day, step)) - 86_400_000);

export type Point = { key: string; rows: number; measured: number | null };
/** A longer gap than this is not drawn step by step: one wrong year would make thousands. */
const MOST_STEPS = 10_000;

/**
 * The server's steps in time, with the empty ones between them, or null where these are too many.
 * Years are its months added up, so an average has none.
 */
export function timeline(groups: readonly Group[], step: Step, measure: Measure): Point[] | null {
  const points = new Map<string, Point>();
  for (const { value, rows, measured } of groups) {
    if (typeof value !== "string" || !isDay(value.slice(0, 10))) continue;
    const key = step === "year" ? `${value.slice(0, 4)}-01-01` : value.slice(0, 10);
    const held = points.get(key);
    points.set(key, {
      key,
      rows: (held?.rows ?? 0) + rows,
      measured: held ? joined(measure.op, held.measured, measured) : measured,
    });
  }
  const days = [...points.keys()].sort();
  const all: Point[] = [];
  for (let day = days[0]; day && day <= days.at(-1)!; day = nextStep(day, step)) {
    if (all.length >= MOST_STEPS) return null;
    all.push(points.get(day) ?? { key: day, rows: 0, measured: empty(measure.op) });
  }
  return all;
}

const empty = (op: Measure["op"]) => (op === "count" || op === "sum" ? 0 : null);
function joined(op: Measure["op"], a: number | null, b: number | null): number | null {
  if (a === null || b === null) return a ?? b;
  if (op === "min") return Math.min(a, b);
  return op === "max" ? Math.max(a, b) : a + b;
}

/** An average of averages is not an average, so it has no years. */
export const stepsOf = (measure: Measure): Step[] =>
  measure.op === "avg" ? ["day", "week", "month"] : ["day", "week", "month", "year"];

type Days = NonNullable<CollectionView["days"]>;
type Span = { from: string; to: string };

/** The whole day, week from Monday, month or year that holds a day. */
export function spanAt(day: string, step: Step): Span {
  const weekday = (new Date(at(day)).getUTCDay() + 6) % 7;
  const from = {
    day,
    week: dayText(at(day) - weekday * 86_400_000),
    month: `${day.slice(0, 8)}01`,
    year: `${day.slice(0, 5)}01-01`,
  }[step];
  return { from, to: stepEnd(from, step) };
}

/** Which whole step the chosen days are, or null for any other range. */
export function stepOf({ from, to }: Pick<Days, "from" | "to">): Step | null {
  if (!from || !to) return null;
  return (
    (["day", "week", "month", "year"] as const).find((step) => {
      const span = spanAt(from, step);
      return span.from === from && span.to === to;
    }) ?? null
  );
}

export const spanBefore = ({ from }: Span, step: Step): Span =>
  spanAt(dayText(at(from) - 86_400_000), step);
export const spanAfter = ({ from }: Span, step: Step): Span => spanAt(nextStep(from, step), step);

/** The days that two ranges share: a bar counts only the chosen days of its step. */
export const within = (span: Span, days: Pick<Days, "from" | "to"> | null): Span => ({
  from: days?.from && days.from > span.from ? days.from : span.from,
  to: days?.to && days.to < span.to ? days.to : span.to,
});

/** A range of days as filters, for a view whose days are those of another field. */
export const asFilters = ({ field, from, to }: Days): Filter[] => [
  ...(from ? [{ field, op: "gte", value: from } as const] : []),
  ...(to ? [{ field, op: "lte", value: to } as const] : []),
];

/** What the memory is asked for, for the rows of a view. */
export function chosen({ filters, days }: CollectionView, fields: readonly Field[]) {
  const timed = (name: string) => isTimed(fields.find((field) => field.name === name));
  return {
    ...(filters.length > 0 && {
      // "Up to" a day takes the whole of it, also where the field holds times.
      filters: filters.map((filter) =>
        filter.op === "lte" && isRealDay(String(filter.value)) && timed(filter.field)
          ? { field: filter.field, op: "lt", value: dayText(at(String(filter.value)) + 86_400_000) }
          : filter
      ),
    }),
    ...(days && (days.from || days.to) && { days: { ...days, timed: timed(days.field) } }),
  };
}
