import { type Field, isDay, type Row, valueIn } from "./collection-view";
import { valueWord } from "./collection-words";

/** Where an item of a plan stands, in the order that a plan is read in. */
export const PLAN_GROUPS = [
  ["done", "Done"],
  ["late", "Late"],
  ["now", "Under way"],
  ["wait", "Waiting on someone"],
  ["next", "Next"],
  ["none", "No date yet"],
  ["idea", "Ideas"],
  ["area", "Areas"],
  ["dropped", "Dropped"],
  ["away", "Put away"],
] as const;
export type Standing = (typeof PLAN_GROUPS)[number][0];

export type PlanItem = {
  row: Row;
  title: string;
  standing: Standing;
  /** "3 days late", "until 4 January" or "4 January to 10 January". */
  when: string;
  from: string | null;
  to: string | null;
  /** The first last day of the item, its window's end or its deadline. It orders what has to end. */
  last: string | null;
  /** Its status is the memory's own word, so Home cannot tell whether it is finished. */
  unsure: boolean;
};
export type Plan = Record<Standing, PlanItem[]>;

const STATUSES = ["candidate", "planned", "active", "blocked", "waiting", "completed", "cancelled"];

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const dayOf = (value: unknown): string | null => {
  const day = text(value).slice(0, 10);
  return isDay(day) ? day : null;
};
const between = (from: string, to: string) =>
  Math.round((Date.parse(to.slice(0, 10)) - Date.parse(from.slice(0, 10))) / 86_400_000);

function sayDay(day: string, today: string): string {
  const away = between(today, day);
  if (away === 0) return "today";
  if (away === 1) return "tomorrow";
  if (away === -1) return "yesterday";
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
    ...(day.slice(0, 4) !== today.slice(0, 4) && Math.abs(away) > 60 && { year: "numeric" }),
  }).format(new Date(`${day}T00:00:00Z`));
}

export function planItem(row: Row, today: string): PlanItem {
  const { values } = row;
  const status = text(values.status);
  const unsure = status !== "" && !STATUSES.includes(status);
  const from = dayOf(values.window_start);
  // A plan can have a field of its own for a deadline, beside the days in which the work is planned.
  const end = dayOf(values.window_end);
  const due = dayOf(values.due);
  const first = end && due ? (due < end ? due : end) : (end ?? due);
  /** The days of the window, and a deadline on another day after them. */
  const say = (window: string) =>
    [window, due && due !== end && `by ${sayDay(due, today)}`].filter(Boolean).join(", ");
  const as = (standing: Standing, when = ""): PlanItem => ({
    row,
    title: text(values.title) || "Without a name",
    standing,
    when,
    // Only the window has a length. Without one, the deadline is a day of its own.
    from: from ?? (end ? null : due),
    to: end ?? from ?? due,
    last: first,
    unsure,
  });
  // An area only gathers items. It has no state, and nobody finishes it.
  if (values.kind === "area") return as("area");
  if (status === "completed") return as("done", first ? sayDay(end ?? first, today) : "");
  if (status === "cancelled") return as("dropped");
  // A memory can have statuses of its own, and Home does not know which of them are finished.
  const said = valueWord(status, { type: "enum", unit: null });
  if (values.lifecycle === "archived") return as("away", said);
  if (unsure) return as("now", said);
  if (first && first < today) {
    const late = between(first, today);
    return as("late", `${late} ${late === 1 ? "day" : "days"} late`);
  }
  if (status === "waiting" || status === "blocked")
    return as("wait", first ? `by ${sayDay(first, today)}` : "");
  if (status === "active" || (from && from <= today))
    return as("now", say(end ? (end === today ? "today" : `until ${sayDay(end, today)}`) : ""));
  if (from && end && from !== end)
    return as("next", say(`${sayDay(from, today)} to ${sayDay(end, today)}`));
  if (from) return as("next", say(sayDay(from, today)));
  if (first) return as("next", `by ${sayDay(first, today)}`);
  return as(status === "candidate" ? "idea" : "none");
}

/** The memory's own priorities, the heaviest first. */
export const PRIORITIES = ["critical", "high", "medium", "low", "none"];
const weight = ({ row }: PlanItem) => {
  const at = PRIORITIES.indexOf(text(row.values.priority).toLowerCase());
  return at < 0 ? PRIORITIES.length : at;
};
/** What is to come begins; everything else ends. */
const sorted = ({ standing, from, last }: PlanItem) =>
  standing === "next" ? (from ?? last) : last;
/** By day, what is done newest first, and always last what has no day; then by weight. */
function inOrder(a: PlanItem, b: PlanItem): number {
  const [one, other] = [sorted(a), sorted(b)];
  if (one && other && one !== other) return one < other === (a.standing !== "done") ? -1 : 1;
  return Number(!one) - Number(!other) || weight(a) - weight(b);
}

export function planOf(rows: readonly Row[], today: string): Plan {
  const plan = Object.fromEntries(PLAN_GROUPS.map(([key]) => [key, []])) as unknown as Plan;
  for (const row of rows) {
    const item = planItem(row, today);
    plan[item.standing].push(item);
  }
  for (const [key] of PLAN_GROUPS) plan[key].sort(inOrder);
  return plan;
}

/** The one item that a plan waits for. */
export const nextItem = (plan: Plan): PlanItem | null =>
  plan.late[0] ??
  plan.now.find(({ last, unsure }) => last && !unsure) ??
  plan.next[0] ??
  plan.now.find(({ unsure }) => !unsure) ??
  plan.wait[0] ??
  plan.none[0] ??
  plan.idea[0] ??
  plan.now[0] ??
  null;

/** "1 under way, 18 to come, 2 ideas". What the line leaves out is named too. */
export function planWords(plan: Plan): string {
  const parts: [number, string][] = [
    [plan.done.length, "done"],
    [plan.now.length, "under way"],
    [plan.late.length, "late"],
    [plan.wait.length, "waiting"],
    [plan.next.length + plan.none.length, "to come"],
    [plan.idea.length, plan.idea.length === 1 ? "idea" : "ideas"],
    [plan.area.length, plan.area.length === 1 ? "area" : "areas"],
    [plan.dropped.length, "dropped"],
    [plan.away.length, "put away"],
  ];
  return parts
    .filter(([number]) => number > 0)
    .map(([number, word]) => `${number} ${word}`)
    .join(", ");
}

export type Goal = { item: PlanItem; done: number; parts: Goal[] };

/** The items under the one that they serve. A circle in the memory ends where it closes. */
export function goalsOf(items: readonly PlanItem[]): { goals: Goal[]; alone: PlanItem[] } {
  const names = new Map<string, PlanItem>();
  for (const item of items) {
    if (item.row.id) names.set(item.row.id, item);
    if (!names.has(item.title)) names.set(item.title, item);
  }
  const above = new Map(
    items.map((item) => {
      const named = text(item.row.values.parent).replace(/^\[\[|\]\]$/g, "");
      const parent = names.get(named) ?? names.get(named.split("/").at(-1)!);
      return [item, parent === item ? undefined : parent];
    })
  );
  const seen = new Set<PlanItem>();
  const grow = (item: PlanItem): Goal => {
    seen.add(item);
    const under = items.filter((each) => above.get(each) === item && !seen.has(each));
    for (const each of under) seen.add(each);
    return {
      item,
      done: under.filter(({ standing }) => standing === "done").length,
      parts: under.map(grow),
    };
  };
  const roots = items.filter((item) => !above.get(item)).map(grow);
  // Items of a circle have no first one: each that nothing reached begins a goal of its own.
  const circles = items
    .filter((item) => !seen.has(item))
    .flatMap((item) => (seen.has(item) ? [] : grow(item)));
  const all = [...roots, ...circles];
  return {
    goals: all.filter(({ parts }) => parts.length > 0),
    alone: all.filter(({ parts }) => parts.length === 0).map(({ item }) => item),
  };
}

/** As many items as Home reads of one plan. */
const MOST_ITEMS = 600;
/**
 * How much of a plan the list of plans reads, and how much its own page. The memory limits the size
 * of an answer, so items with long texts take more answers than their number says.
 */
export const IN_LIST = { most: MOST_ITEMS, answers: 4 };
export const ON_PAGE = { most: MOST_ITEMS, answers: 20 };

const PLAN_FIELDS: readonly [name: string, type: string][] = [
  ["title", "string"],
  ["status", "enum"],
  ["priority", "enum"],
  ["window_start", "date"],
  ["window_end", "date"],
  ["due", "date"],
  ["health", "enum"],
  ["kind", "enum"],
  ["horizon", "enum"],
  ["commitment", "enum"],
  ["lifecycle", "enum"],
];
/** Every item has these; the memory refuses a question about a field that no item holds. */
const ALWAYS = new Set(["title", "status", "priority", "health", "kind", "horizon", "commitment"]);

/** What the memory server puts beside them. */
const SERVERS = new Set(["id", "row_id", "changed"]);

/** The fields of a plan, which the memory does not describe as it does a collection's. */
export function planFields(rows: readonly Row[], named: readonly string[] = []): Field[] {
  const held = new Set([...named, ...rows.flatMap(({ values }) => Object.keys(values))]);
  // Where nothing was put away, every item says the same there.
  if (rows.every(({ values }) => values.lifecycle !== "archived")) held.delete("lifecycle");
  const known = PLAN_FIELDS.filter(([name]) => ALWAYS.has(name) || held.has(name));
  const others = [...held].filter(
    (name) => !SERVERS.has(name) && !PLAN_FIELDS.some(([each]) => each === name)
  );
  return [
    ...known.map(([name, type]) => ({
      name,
      type,
      unit: null,
      description: null,
      values:
        type === "enum"
          ? [
              ...new Set([
                ...(name === "status" ? STATUSES : []),
                ...rows.map((row) => text(valueIn(row, name))),
              ]),
            ].filter(Boolean)
          : null,
    })),
    ...others.map((name) => ({
      name,
      type: name === "parent" ? "link" : "string",
      unit: null,
      description: null,
      values: null,
    })),
  ];
}
