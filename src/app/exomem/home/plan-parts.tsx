"use client";

import Link from "next/link";
import { type CSSProperties, useLayoutEffect, useRef, useState } from "react";
import { collectionHref, nextStep, valueIn } from "./collection-view";
import { itemsWord, stepWord, valueWord, valueWords, wholeDay } from "./collection-words";
import { count } from "./home-format";
import {
  type Goal,
  goalsOf,
  type Plan,
  PLAN_GROUPS,
  planFields,
  type PlanItem,
  planWords,
  type Standing,
} from "./plan-view";
import collections from "./home-collections.module.css";
import library from "./home-library.module.css";
import styles from "./home-plans.module.css";

/** What moves through time. An area only gathers items, and the table has what was left. */
const LINE = PLAN_GROUPS.filter(([key]) => !["area", "dropped", "away"].includes(key));
const NAMES = Object.fromEntries(PLAN_GROUPS) as Record<Standing, string>;

const Sign = ({ of }: { of: Standing | "today" }) => (
  <i className={styles.sign} data-of={of} aria-hidden="true" />
);

/** Each item as a sign on a line, or the parts by their share where the items are many. */
export function Rail({ plan, most }: { plan: Plan; most: number }) {
  const number = LINE.reduce((sum, [key]) => sum + plan[key].length, 0);
  if (number === 0) return null;
  if (number <= most)
    return (
      <span className={styles.rail} aria-hidden="true">
        {LINE.flatMap(([key]) =>
          plan[key].map((_item, place) => <Sign key={`${key}${place}`} of={key} />)
        )}
      </span>
    );
  return (
    <span className={styles.rail} data-parts="" aria-hidden="true">
      {LINE.filter(([key]) => plan[key].length > 0).map(([key]) => (
        <i key={key} data-of={key} style={{ flexGrow: plan[key].length }} />
      ))}
    </span>
  );
}

function Item({ id, item, under }: { id: string; item: PlanItem; under?: string }) {
  const face = (
    <>
      <Sign of={item.standing} />
      <span>
        {item.title}
        {under && <small>{under}</small>}
      </span>
      <em>{item.when}</em>
      <span className="sr-only">{NAMES[item.standing]}</span>
    </>
  );
  return item.row.id ? (
    <Link
      href={collectionHref("plans", `${id}/${item.row.id}`)}
      prefetch={false}
      className={styles.item}
    >
      {face}
    </Link>
  ) : (
    <span className={styles.item}>{face}</span>
  );
}

const SHOWN = 14;

function Part({
  id,
  of,
  items,
  under,
}: {
  id: string;
  of: Standing;
  items: PlanItem[];
  under: (item: PlanItem) => string;
}) {
  const folds = of === "done";
  const [open, setOpen] = useState(!folds);
  const [all, setAll] = useState(false);
  const heading = (
    <>
      {NAMES[of]} <small>{count(items.length)}</small>
    </>
  );
  return (
    <section className={styles.part}>
      <h2>
        {folds ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
            {heading}
            <svg width="10" height="7" viewBox="0 0 10 7" aria-hidden="true">
              <path d="M1 1l4 4 4-4" />
            </svg>
          </button>
        ) : (
          heading
        )}
      </h2>
      {open && (
        <ul>
          {(all ? items : items.slice(0, SHOWN)).map((item, place) => (
            <li key={item.row.id ?? place}>
              <Item id={id} item={item} under={under(item)} />
            </li>
          ))}
        </ul>
      )}
      {open && !all && items.length > SHOWN && (
        <button type="button" className={library.more} onClick={() => setAll(true)}>
          {count(items.length - SHOWN)} more
        </button>
      )}
    </section>
  );
}

function GoalPart({ id, goal }: { id: string; goal: Goal }) {
  return (
    <li>
      <Item id={id} item={goal.item} />
      {goal.parts.length > 0 && (
        <>
          <p className={styles.done}>
            {count(goal.done)} of {count(goal.parts.length)} done
          </p>
          <ul>
            {goal.parts.map((part, place) => (
              <GoalPart key={part.item.row.id ?? place} id={id} goal={part} />
            ))}
          </ul>
        </>
      )}
    </li>
  );
}

const parentOf = ({ row }: PlanItem) => valueWord(row.values.parent, { type: "link", unit: null });

/** The plan as a line through time, with today between what is under way and what is next. */
export function PlanLine({ id, plan, today }: { id: string; plan: Plan; today: string }) {
  const [by, setBy] = useState<"date" | "goal">("date");
  const items = [...LINE.flatMap(([key]) => plan[key]), ...plan.area];
  const { goals, alone } = goalsOf(items);
  const title = new Map(items.map((item) => [item.row.id, item.title]));
  const under = (item: PlanItem) => {
    const parent = item.row.values.parent;
    return (typeof parent === "string" && title.get(parent)) || parentOf(item);
  };
  const now = (
    <p className={styles.today}>
      <Sign of="today" />
      Today <small>{wholeDay(today)}</small>
    </p>
  );
  const first = LINE.slice(0, 4);
  const after = [...LINE.slice(4), ...PLAN_GROUPS.filter(([key]) => key === "area")];
  const parts = (of: readonly (typeof PLAN_GROUPS)[number][]) =>
    of.map(
      ([key]) =>
        plan[key].length > 0 && <Part key={key} id={id} of={key} items={plan[key]} under={under} />
    );
  return (
    <>
      <Rail plan={plan} most={60} />
      <div className={styles.sum}>
        <span>{planWords(plan)}</span>
        {goals.length > 0 && (
          <div className={collections.steps} role="group" aria-label="Order">
            <button type="button" aria-pressed={by === "date"} onClick={() => setBy("date")}>
              By date
            </button>
            <button type="button" aria-pressed={by === "goal"} onClick={() => setBy("goal")}>
              By goal
            </button>
          </div>
        )}
      </div>
      {by === "goal" && goals.length > 0 ? (
        <div className={styles.goals}>
          <ul>
            {goals.map((goal, place) => (
              <GoalPart key={goal.item.row.id ?? place} id={id} goal={goal} />
            ))}
          </ul>
          {alone.length > 0 && (
            <>
              <h2>On their own</h2>
              <ul>
                {alone.map((item, place) => (
                  <li key={item.row.id ?? place}>
                    <Item id={id} item={item} />
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      ) : (
        <div className={styles.line}>
          {parts(first)}
          {now}
          {parts(after)}
        </div>
      )}
    </>
  );
}

const DAY = 86_400_000;

/** The items with a date, each as a bar between its days. */
export function PlanTimeline({ id, plan, today }: { id: string; plan: Plan; today: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const phone = window.matchMedia("(max-width: 699px)");
    const change = () => setNarrow(phone.matches);
    change();
    phone.addEventListener("change", change);
    return () => phone.removeEventListener("change", change);
  }, []);
  const all = PLAN_GROUPS.flatMap(([key]) => plan[key]);
  const dated = all
    .filter(({ from, to }) => from || to)
    .sort((a, b) => (a.from ?? a.to)!.localeCompare((b.from ?? b.to)!));
  if (dated.length === 0) return <p className={library.empty}>None of these items has a date.</p>;
  const days = [today, ...dated.flatMap(({ from, to }) => [from, to])]
    .filter((day): day is string => day !== null)
    .sort();
  const start = Date.parse(days[0]) - 6 * DAY;
  const end = Date.parse(days.at(-1)!) + 10 * DAY;
  const x = (day: string) => ((Date.parse(day) - start) / (end - start)) * 100;
  const months: string[] = [];
  let month = nextStep(`${new Date(start).toISOString().slice(0, 7)}-01`, "month");
  for (; Date.parse(month) < end && months.length < 240; month = nextStep(month, "month"))
    months.push(month);
  const every = Math.ceil(months.length / (narrow ? 2 : 8));
  const without = all.length - dated.length;
  // One drawing of the months for all rows: a long plan has too many lines for each row's own.
  const lines = months.map((each) => {
    const [left, line] = [`${x(each)}%`, "var(--exo-rule)"];
    return `transparent ${left}, ${line} ${left} calc(${left} + 1px), transparent calc(${left} + 1px)`;
  });
  const drawn = {
    "--months": lines.length ? `linear-gradient(90deg, ${lines.join(", ")})` : "none",
  };
  return (
    <div className={styles.timeline} ref={box} style={drawn as CSSProperties}>
      <div className={styles.months} aria-hidden="true">
        {months.map(
          (each, place) =>
            place % every === 0 && (
              <span key={each} style={{ left: `${x(each)}%` }}>
                {place === 0 || each.endsWith("-01-01")
                  ? stepWord(each, "month")
                  : stepWord(each, "month").slice(0, 3)}
              </span>
            )
        )}
      </div>
      <div className={styles.now} aria-hidden="true">
        <span style={{ left: `${x(today)}%` }}>Today</span>
      </div>
      <ul>
        {dated.map((item, place) => {
          const from = item.from ?? item.to!;
          const to = item.to ?? item.from!;
          const point = from >= to;
          const face = (
            <>
              <b>{item.title}</b>
              <span aria-hidden="true">
                <i data-now="" style={{ left: `${x(today)}%` }} />
                {point ? (
                  <span style={{ left: `${x(from)}%` }}>
                    <Sign of={item.standing} />
                  </span>
                ) : (
                  <span
                    data-bar={item.standing}
                    style={{ left: `${x(from)}%`, width: `max(8px, ${x(to) - x(from)}%)` }}
                  />
                )}
              </span>
              <em>{item.when || NAMES[item.standing]}</em>
            </>
          );
          return (
            <li key={item.row.id ?? place}>
              {item.row.id ? (
                <Link href={collectionHref("plans", `${id}/${item.row.id}`)} prefetch={false}>
                  {face}
                </Link>
              ) : (
                <span>{face}</span>
              )}
            </li>
          );
        })}
      </ul>
      {without > 0 && <p className={styles.done}>{itemsWord(without)} without a date</p>}
    </div>
  );
}

const SIDES = { status: "By status", priority: "By priority", horizon: "By horizon" } as const;
const ORDERS: Record<keyof typeof SIDES, readonly string[]> = {
  status: ["active", "planned", "blocked", "waiting", "candidate", "completed", "cancelled"],
  priority: ["critical", "urgent", "high", "medium", "normal", "low", "none"],
  horizon: ["today", "week", "month", "quarter", "year", "later"],
};

/** The items as cards, one column for each state. */
export function PlanBoard({ id, plan }: { id: string; plan: Plan }) {
  const [by, setBy] = useState<keyof typeof SIDES>("status");
  const all = PLAN_GROUPS.flatMap(([key]) => plan[key]);
  const columns = new Map<string, PlanItem[]>();
  for (const item of all) {
    const value = String(valueIn(item.row, by) ?? "");
    columns.set(value, [...(columns.get(value) ?? []), item]);
  }
  const order = (value: string) => {
    const place = ORDERS[by].indexOf(value);
    return place < 0 ? ORDERS[by].length : place;
  };
  const sorted = [...columns].sort(([a], [b]) => order(a) - order(b) || a.localeCompare(b, "en"));
  const words = valueWords(
    sorted.map(([value]) => value),
    planFields([]).find(({ name }) => name === by) ?? { type: "enum", unit: null }
  );
  return (
    <>
      <div className={styles.by}>
        <label>
          <span className="sr-only">Columns</span>
          <select value={by} onChange={({ target }) => setBy(target.value as keyof typeof SIDES)}>
            {Object.entries(SIDES).map(([value, word]) => (
              <option key={value} value={value}>
                {word}
              </option>
            ))}
          </select>
        </label>
        <span>{itemsWord(all.length)}</span>
      </div>
      <div
        className={styles.board}
        tabIndex={0}
        role="region"
        aria-label={`Items ${SIDES[by].toLowerCase()}`}
      >
        {sorted.map(([value, items], place) => (
          <section key={value}>
            <h2>
              {words[place]} <small>{count(items.length)}</small>
            </h2>
            <Cards id={id} items={items} by={by} />
          </section>
        ))}
      </div>
    </>
  );
}

function Cards({ id, items, by }: { id: string; items: PlanItem[]; by: string }) {
  const [all, setAll] = useState(false);
  return (
    <ul>
      {(all ? items : items.slice(0, SHOWN)).map((item, place) => {
        const said = (name: string) => {
          const value = valueIn(item.row, name);
          return name === by || value === "none" || value === "unknown"
            ? ""
            : valueWord(value, { type: "enum", unit: null });
        };
        const urgent = item.row.values.priority === "critical";
        const face = (
          <>
            {item.title}
            <span>
              {item.when && <small>{item.when}</small>}
              {said("health") && <small>{said("health")}</small>}
              {said("priority") && (
                <small data-urgent={urgent ? "" : undefined}>{said("priority")}</small>
              )}
            </span>
          </>
        );
        return (
          <li key={item.row.id ?? place}>
            {item.row.id ? (
              <Link href={collectionHref("plans", `${id}/${item.row.id}`)} prefetch={false}>
                {face}
              </Link>
            ) : (
              <span>{face}</span>
            )}
          </li>
        );
      })}
      {!all && items.length > SHOWN && (
        <li>
          <button type="button" className={library.more} onClick={() => setAll(true)}>
            {count(items.length - SHOWN)} more
          </button>
        </li>
      )}
    </ul>
  );
}
