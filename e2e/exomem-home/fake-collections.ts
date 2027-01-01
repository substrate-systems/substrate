// The memory server's answers for collections and plans, over rows that a test invents. Only the
// questions that Home asks are here: a filter, a range of days, one sorting, pages and groups.

type Values = Record<string, unknown>;
export type FakeCollection = {
  id: string;
  title: string;
  folder?: string;
  plan?: boolean;
  /** Kept in files: the typed question about groups is refused, as the real server does. */
  inFiles?: boolean;
  /** In the store's short form, which lists no values of a text. */
  unlisted?: boolean;
  /** So many rows that an order takes too long, and a filtered count needs the longer limit. */
  slow?: boolean;
  key?: string[];
  fields: Record<string, { type: string; unit?: string }>;
  /** Each with the id that names it. */
  rows: (Values & { id: string })[];
  /** Left out of an answer that names no columns and asks for nothing else. */
  longText?: string[];
  /** Set by a test that changes the collection between two pages. */
  version?: number;
};

type Filter = { column: string; op: string; value?: unknown };
type Typed = {
  where?: { all: { field: string; op: string; value?: unknown }[] };
  execution_profile?: string;
  group_by: { field: string; bucket?: string; from?: string; to?: string }[];
  aggregates: { home_measured: { op: string; field?: string } };
  page: { limit: number; after?: string };
};
type Options = {
  aggregate?: string;
  date_column?: string;
  date_from?: string;
  date_to?: string;
  query?: Typed;
  detail?: string;
  lifecycle?: string;
};
/** The real server sends each row twice within 32 KB. */
const BUDGET = 30_000;

const refusal = (code: string) => ({ error: { code, message: code } });

const ID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;
/** The plain question compares by the number that a value begins with, a day and an id apart. */
function leading(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || /^\d{4}-\d{2}/.test(value) || ID.test(value)) return null;
  const found = /^[+-]?\d+(?:\.\d+)?/.exec(value.trim());
  return found && Number(found[0]);
}

function matches(row: Values, { column, op, value }: Filter, typed = false): boolean {
  const held = row[column];
  if (op === "missing") return held === undefined || held === null || held === "";
  if (held === undefined || held === null) return false;
  if (op === "in") return (value as unknown[]).map(String).includes(String(held));
  if (op === "icontains") return String(held).toLowerCase().includes(String(value).toLowerCase());
  const numbers = typed ? [null, null] : [leading(held), leading(value)];
  const [left, right] = (numbers.includes(null) ? [held, value] : numbers) as [string, string];
  if (op === "eq") return left === right;
  if (op === "lt") return left < right;
  return op === "gte" ? left >= right : left <= right;
}

function bucketOf(day: string, bucket: string): string {
  if (bucket === "month") return `${day.slice(0, 7)}-01`;
  if (bucket === "day") return day.slice(0, 10);
  const date = new Date(`${day.slice(0, 10)}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

function measure(rows: Values[], op: string, field?: string): number | null {
  if (op === "count" || !field) return rows.length;
  const numbers = rows.map((row) => row[field]).filter((each) => typeof each === "number");
  if (numbers.length === 0) return null;
  const sum = numbers.reduce((all, each) => all + each, 0);
  if (op === "sum") return sum;
  if (op === "avg") return sum / numbers.length;
  return op === "min" ? Math.min(...numbers) : Math.max(...numbers);
}

function grouped(rows: Values[], by: string, bucket?: string) {
  const groups = new Map<unknown, Values[]>();
  for (const row of rows) {
    const held = row[by];
    const value = bucket && typeof held === "string" ? bucketOf(held, bucket) : held;
    groups.set(value, [...(groups.get(value) ?? []), row]);
  }
  return [...groups];
}

export function queryCollections(all: FakeCollection[], plans: boolean, args: Values): unknown {
  if (args.collection === undefined)
    return {
      collections: all
        .filter(({ plan }) => Boolean(plan) === plans)
        .map(({ id, title, folder, rows }) => ({
          collection_id: id,
          title,
          manifest_path: `Knowledge Base/${plans ? "Planning" : "Records"}/${folder ? `${folder}/` : ""}${title}/_collection.md`,
          lifecycle: "active",
          committed: rows.length,
        })),
      truncated: { collections: false },
      unreadable_manifests: [],
    };
  const found = all.find(({ id }) => id === args.collection);
  if (!found) return refusal("COLLECTION_NOT_FOUND");
  const idField = plans ? "plan_id" : "record_id";
  const options = (args.options ?? {}) as Options;
  const state = options.lifecycle ?? "active";
  if (!plans && options.lifecycle) return refusal("INVALID_ARGUMENT");
  let rows: Values[] = found.rows
    .filter(({ lifecycle = "active" }) => !plans || state === "all" || lifecycle === state)
    .map(({ id, ...values }) => ({ ...values, [idField]: id }));
  const known = new Set([idField, ...Object.keys(found.fields)]);
  const filters = (args.filters ?? []) as Filter[];
  if (filters.some(({ column }) => !known.has(column)))
    return refusal("INVALID_RECORD_QUERY_FIELD");
  rows = rows.filter((row) => filters.every((filter) => matches(row, filter)));
  const { date_column: days, date_from: from, date_to: to } = options;
  if (days && from)
    rows = rows.filter((row) => matches(row, { column: days, op: "gte", value: from }));
  if (days && to) rows = rows.filter((row) => matches(row, { column: days, op: "lte", value: to }));

  if (options.query) {
    if (found.inFiles) return refusal("QUERY_UNAVAILABLE");
    const { where, group_by, aggregates, page, execution_profile } = options.query;
    if (found.slow && where && execution_profile !== "analytics") return refusal("QUERY_TIMEOUT");
    const [{ field, bucket, from: first, to: last }] = group_by;
    for (const { field: column, op, value } of where?.all ?? []) {
      const { type } = found.fields[column] ?? { type: "" };
      if (type === "link") return refusal("QUERY_FIELD_UNAVAILABLE");
      if (type === "datetime") return refusal("QUERY_VALUE_INVALID");
      rows = rows.filter((row) => matches(row, { column, op, value }, true));
    }
    // A step takes only what has a day, and a time has one only with its zone.
    const dated = (row: Values) =>
      found.fields[field].type === "datetime"
        ? /(Z|[+-]\d\d:\d\d)$/.test(String(row[field] ?? ""))
        : typeof row[field] === "string";
    const undated = bucket ? found.rows.filter((row) => !dated(row)).length : 0;
    if (bucket) rows = rows.filter(dated);
    if (first) rows = rows.filter((row) => String(row[field]).slice(0, 10) >= first);
    if (last) rows = rows.filter((row) => String(row[field]).slice(0, 10) <= last);
    const groups = grouped(rows, field, bucket)
      .map(([value, of]) => ({
        ...(value !== undefined && { [field]: value }),
        home_rows: of.length,
        home_measured: measure(of, aggregates.home_measured.op, aggregates.home_measured.field),
      }))
      .sort((a, b) =>
        bucket
          ? String((a as Values)[field]).localeCompare(String((b as Values)[field]))
          : (b.home_measured ?? 0) - (a.home_measured ?? 0)
      );
    const begin = Number(page.after ?? 0);
    const answer = { flagged_rows: undated, flagged_scope: "collection" };
    // With a filter every answer holds all groups, and the cursor leads through the rows.
    if (where) {
      const more = begin + 25 < rows.length;
      return {
        ...answer,
        groups: groups.map((group) => ({ ...group, combined: { count: group.home_rows } })),
        combined: { count: rows.length },
        has_more: more,
        next_cursor: more ? String(begin + 25) : null,
      };
    }
    if (groups.length > 1000) return refusal("QUERY_GROUP_LIMIT");
    const more = begin + page.limit < groups.length;
    return {
      ...answer,
      groups: groups.slice(begin, begin + page.limit),
      has_more: more,
      next_cursor: more ? String(begin + page.limit) : null,
    };
  }
  const total = { total_matched: rows.length };
  if (options.aggregate) {
    const [op, field] = options.aggregate.split(/:(.*)/);
    if (op === "group") {
      const groups = grouped(rows, field)
        .map(([value, of]) => ({ value: value ?? null, count: of.length }))
        .sort((a, b) => String(a.value).localeCompare(String(b.value)));
      return {
        ...total,
        aggregate: { groups: groups.slice(0, 20), truncated: groups.length > 20 },
      };
    }
    return {
      ...total,
      aggregate: {
        [op]: measure(rows, op, field),
        ...(field && { n: rows.filter((row) => typeof row[field] === "number").length }),
      },
    };
  }
  const sort = args.sort_by as string | undefined;
  if (sort && !known.has(sort)) return refusal("INVALID_RECORD_QUERY_FIELD");
  if (sort && found.slow) return refusal("QUERY_TIMEOUT");
  if (sort)
    rows = [...rows].sort(
      (a, b) =>
        String(a[sort] ?? "").localeCompare(String(b[sort] ?? ""), "en", { numeric: true }) *
        (args.descending ? -1 : 1)
    );
  const now = found.version ?? 0;
  const [version, begin, inside] = String(args.more ?? `${now} 0 0`)
    .split(" ")
    .map(Number);
  if (version !== now) return refusal(plans ? "STALE_PLAN_SNAPSHOT" : "STALE_RECORD_SNAPSHOT");
  const columns = args.columns as string[] | undefined;
  if (plans && options.detail) return refusal("INVALID_ARGUMENT");
  // A plan has no described fields: one that no item holds is unknown to it.
  const held = new Set(plans ? found.rows.flatMap((row) => Object.keys(row)) : known);
  if (columns?.some((name) => !held.has(name))) return refusal("INVALID_RECORD_QUERY_FIELD");
  const long = !columns && options.detail !== "full" && !sort && filters.length === 0 && !days;
  const shown = rows.map((row, place) => ({
    ...Object.fromEntries(
      Object.entries(row).filter(
        ([name]) =>
          name === idField ||
          (columns ? columns.includes(name) : !(long && found.longText?.includes(name)))
      )
    ),
    collection_id: found.id,
    item_version: "v",
    changed: "2026-01-02T10:00:00Z",
    ["id" in found.fields ? "row_id" : "id"]: `lantern.${1000 + place}`,
  }));
  const end = Math.min(rows.length, begin + (inside ? 1 : Number(args.limit ?? 25)));
  const page: Values[] = [];
  let bytes = 0;
  for (const row of shown.slice(begin, end)) {
    bytes += JSON.stringify(row).length * 2;
    if (bytes > BUDGET) break;
    page.push(row);
  }
  const mark = (at: number, part = 0) => (at < rows.length ? `${now} ${at} ${part}` : null);
  if (page.length > 0 || begin >= rows.length)
    return { ...total, rows: page, continuation: mark(begin + page.length) };
  // One row that does not fit comes as the parts of its text.
  // By characters, as the real one counts them, and not by JavaScript's halves of an emoji.
  const text = [...JSON.stringify({ row: shown[begin], source_versions: [] })];
  const stop = Math.min(text.length, inside + BUDGET / 2);
  return {
    ...total,
    rows: [],
    continuation: stop < text.length ? mark(begin, stop) : mark(begin + 1),
    fragment: {
      start: inside,
      end: stop,
      total: text.length,
      text: text.slice(inside, stop).join(""),
    },
  };
}

export function describeCollection(all: FakeCollection[], id: string): unknown {
  const found = all.find((each) => each.id === id);
  if (!found) return refusal("COLLECTION_NOT_FOUND");
  const contract = { title: found.title, semantic_profile: found.plan ? "planning" : "records" };
  if (found.plan) return { contract };
  return {
    contract,
    natural_key: found.key ?? [],
    fields: found.fields,
    observed_values: Object.fromEntries(
      Object.entries(found.fields)
        .filter(([, { type }]) => type === "string" && !found.unlisted)
        .map(([name]) => {
          const values = grouped(found.rows, name)
            .filter(([value]) => typeof value === "string")
            .map(([value, of]) => ({
              value: String(value).slice(0, 120),
              count: of.length,
              value_truncated: String(value).length > 120,
            }));
          return [name, { values: values.slice(0, 20), truncated: values.length > 20 }];
        })
    ),
  };
}
