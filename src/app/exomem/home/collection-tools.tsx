"use client";

import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/exomem/Button";
import { Popover } from "@/components/exomem/Popover";
import { csvOf, fileName, jsonOf, MOST_ROWS, saveFile } from "./collection-file";
import { everyRow, refused } from "./collection-reads";
import { type Show, useCollectionRead, useLeave, useWords } from "./collection-state";
import {
  chosen,
  type CollectionView,
  type Field,
  type Filter,
  fieldWord,
  isCurrency,
  isDate,
  isNumber,
  isTimed,
  LONGEST,
  MOST_FILTERS,
  spanAfter,
  spanAt,
  spanBefore,
  type Step,
  stepOf,
  timeline,
  type Sort,
  withFilters,
} from "./collection-view";
import { filterWord, itemsWord, stepWord, valueWords, wholeDay } from "./collection-words";
import { count } from "./home-format";
import { useHome } from "./home-provider";
import { planFields } from "./plan-view";
import type { CollectionGroups } from "@/lib/exomem-hosted/cloud-collections";
import styles from "./home-collections.module.css";

/** A button with a small surface under it. */
export function Drop({
  label,
  className = styles.tool,
  children,
}: {
  label: ReactNode;
  className?: string;
  children: (leave: () => void) => ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const leave = useCallback(() => setOpen(false), []);
  const opened = useRef(false);
  useEffect(() => {
    // What had the keyboard went with the surface, so the button takes it back.
    if (opened.current && !open && document.activeElement === document.body)
      box.current?.querySelector("button")?.focus({ preventScroll: true });
    opened.current = open;
  }, [open]);
  useLeave(open, box, leave);
  return (
    <div className={styles.drop} ref={box}>
      <button
        type="button"
        className={className}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {label}
      </button>
      {open && (
        <div className={styles.under}>
          <Popover label={typeof label === "string" ? label : "Choose"}>{children(leave)}</Popover>
        </div>
      )}
    </div>
  );
}

const Down = () => (
  <svg className={styles.down} width="10" height="7" viewBox="0 0 10 7" aria-hidden="true">
    <path d="M1 1l4 4 4-4" />
  </svg>
);

const EMPTY = "missing";

function FilterForm({
  id,
  fields,
  add,
}: {
  id?: string;
  fields: Field[];
  add: (filters: Filter[]) => void;
}) {
  const [name, setName] = useState(fields[0]?.name ?? "");
  const [empty, setEmpty] = useState(false);
  const field = useWords(
    id,
    fields.find((each) => each.name === name)
  );
  // Amounts wait for one whole currency, also where there are too many of them to list.
  const exact = Boolean(field?.values) || isCurrency(field);
  const between = isNumber(field) || isDate(field);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!field) return;
    if (empty) return add([{ field: name, op: EMPTY }]);
    const form = new FormData(event.currentTarget);
    const said = (part: string) => String(form.get(part) ?? "").trim();
    const value = (text: string) => (isNumber(field) ? Number(text) : text);
    if (between)
      return add(
        (["gte", "lte"] as const).flatMap((op) =>
          said(op) ? [{ field: name, op, value: value(said(op)) }] : []
        )
      );
    const text = said("value");
    if (field.type === "boolean") return add([{ field: name, op: "eq", value: text === "yes" }]);
    if (text) add([{ field: name, op: exact ? "eq" : "icontains", value: text }]);
  };
  return (
    <form className={styles.form} onSubmit={submit}>
      <label>
        Column
        <select value={name} onChange={({ target }) => setName(target.value)}>
          {fields.map((each) => (
            <option key={each.name} value={each.name}>
              {fieldWord(each.name)}
            </option>
          ))}
        </select>
      </label>
      {/* A new column gets new fields, so that no value of the last one stays. */}
      <fieldset key={name} disabled={empty}>
        {between ? (
          (["gte", "lte"] as const).map((op) => (
            <label key={op}>
              {op === "gte" ? "From" : "Up to"}
              <input name={op} type={isDate(field) ? "date" : "number"} step="any" />
            </label>
          ))
        ) : field?.type === "boolean" ? (
          <label>
            Is
            <select name="value">
              <option value="yes">Yes</option>
              <option value="no">No</option>
            </select>
          </label>
        ) : field?.values ? (
          <label>
            Is
            <select name="value">
              {field.values.map((value, place) => (
                <option key={value} value={value}>
                  {valueWords(field.values!, field)[place]}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            {exact ? "Is" : "Has"}
            <input name="value" type="text" autoComplete="off" maxLength={LONGEST} />
          </label>
        )}
      </fieldset>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={empty}
          onChange={({ target }) => setEmpty(target.checked)}
        />
        Only where it is empty
      </label>
      <Button size="row" type="submit">
        Add filter
      </Button>
    </form>
  );
}

export function FilterTool({
  id,
  fields,
  view,
  show,
}: {
  /** The collection, whose fixed words the memory is asked for. A plan's stand in its fields. */
  id?: string;
  fields: Field[];
  view: CollectionView;
  show: Show;
}) {
  const usable = fields.filter(({ type }) => type !== "array" && type !== "object");
  if (usable.length === 0) return null;
  return (
    <Drop
      label={
        <>
          Filter <Down />
        </>
      }
    >
      {(leave) =>
        // One form can give two filters, from and up to.
        view.filters.length > MOST_FILTERS - 2 ? (
          <p>These are as many filters as your memory takes at once. Take one away first.</p>
        ) : (
          <FilterForm
            id={id}
            fields={usable}
            add={(filters) => {
              leave();
              show({ filters: withFilters(view.filters, filters) ?? view.filters });
            }}
          />
        )
      }
    </Drop>
  );
}

/** What is in force, each with the way to take it away. */
export function Chosen({
  fields,
  view,
  show,
}: {
  fields: Field[];
  view: CollectionView;
  show: Show;
}) {
  const box = useRef<HTMLDivElement>(null);
  const gone = useRef<number | null>(null);
  useEffect(() => {
    if (gone.current === null) return;
    // The keyboard goes on at the chip that took the place, or here, over the table.
    const chips = box.current!.querySelectorAll<HTMLElement>("li > button");
    (chips[Math.min(gone.current, view.filters.length - 1)] ?? box.current!).focus({
      preventScroll: true,
    });
    gone.current = null;
  }, [view.filters.length]);
  const without = (filters: Filter[], place: number) => {
    gone.current = place;
    show({ filters });
  };
  const chips = view.filters.length > 0 && (
    <ul className={styles.chosen} aria-label="Filters">
      {view.filters.map((filter, place) => {
        const word = filterWord(
          filter,
          fields.find(({ name }) => name === filter.field)
        );
        return (
          <li key={`${place} ${word}`}>
            <button
              type="button"
              aria-label={`Remove the filter: ${word}`}
              onClick={() =>
                without(
                  view.filters.filter((_each, at) => at !== place),
                  place
                )
              }
            >
              {word}
              <svg width="9" height="9" viewBox="0 0 9 9" aria-hidden="true">
                <path d="M1 1l7 7M8 1L1 8" />
              </svg>
            </button>
          </li>
        );
      })}
      {view.filters.length > 1 && (
        <li>
          <button type="button" className={styles.link} onClick={() => without([], 0)}>
            Clear all
          </button>
        </li>
      )}
    </ul>
  );
  return (
    <div ref={box} tabIndex={-1} className={styles.chips}>
      {chips}
    </div>
  );
}

type Saving =
  { state: "ready" } | { state: "reading"; read: number } | { state: "failed"; why: string };

/** Enough for the most rows with long texts; past it the file would take many minutes. */
const MOST_ANSWERS = 400;

/** The rows of the filter in force, as one file that the browser builds. */
export function ExportTool({
  of,
  id,
  title,
  fields,
  view,
  order,
  total,
  failed,
}: {
  of: "collections" | "plans";
  id: string;
  title: string;
  fields: Field[];
  view: CollectionView;
  order: Sort | null;
  /** The memory's own number of these rows, null until it is known. */
  total: number | null;
  /** The memory gave no number, so none is on its way. */
  failed: boolean;
}) {
  const { library } = useHome();
  const [saving, setSaving] = useState<Saving>({ state: "ready" });
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  const save = async (kind: "csv" | "json") => {
    if (saving.state === "reading") return;
    setSaving({ state: "reading", read: 0 });
    try {
      const all = await everyRow(
        library.ask,
        {
          of,
          id,
          ...chosen(view, fields),
          ...(order && { sort: order }),
          most: MOST_ROWS,
          answers: MOST_ANSWERS,
        },
        (read) => {
          // Nobody waits for the file of a page that they left.
          if (!here.current) throw new Error("left");
          setSaving({ state: "reading", read });
        }
      );
      if (refused(all) && all.refused !== "changed") throw new Error(all.refused);
      if (refused(all))
        return setSaving({
          state: "failed",
          why: "These items changed while they were read, so no file was made. Try again.",
        });
      if (all.rows.length < all.total)
        return setSaving({
          state: "failed",
          why: "These items are too large for one file from here, so none was made. Filter them, or ask your assistant to export them all.",
        });
      // A plan's fields are known from its items, and here all of them were read.
      const columns =
        of === "plans"
          ? planFields(
              all.rows,
              fields.map(({ name }) => name)
            )
          : fields;
      saveFile(fileName(title, kind), kind, (kind === "csv" ? csvOf : jsonOf)(columns, all.rows));
      setSaving({ state: "ready" });
    } catch {
      setSaving({
        state: "failed",
        why: "Some items could not be read, so no file was made. Try again.",
      });
    }
  };
  return (
    <Drop label="Export">
      {() => (
        <div className={styles.form}>
          {total === null ? (
            <p>
              {failed
                ? "These items can’t be counted right now, so there is no file of them."
                : "Counting the items…"}
            </p>
          ) : total > MOST_ROWS ? (
            <p>
              A file from here holds up to {count(MOST_ROWS)} items, and these are {count(total)}.
              Filter them, or ask your assistant to export them all.
            </p>
          ) : total === 0 ? (
            <p>There is nothing to export here.</p>
          ) : (
            <>
              <p>{itemsWord(total)}, with every column.</p>
              {(["csv", "json"] as const).map((kind) => (
                <Button
                  key={kind}
                  size="row"
                  working={saving.state === "reading"}
                  onClick={() => void save(kind)}
                >
                  {kind === "csv" ? "For a spreadsheet (CSV)" : "For a program (JSON)"}
                </Button>
              ))}
              <p role="status">
                {saving.state === "reading" && `Reading ${count(saving.read)} of ${count(total)}…`}
                {saving.state === "failed" && saving.why}
              </p>
            </>
          )}
        </div>
      )}
    </Drop>
  );
}

const STEPS: readonly [Step, string][] = [
  ["year", "Year"],
  ["month", "Month"],
  ["week", "Week"],
  ["day", "Day"],
];
/** More bars than this are too thin to press, so years stand for months. */
const MOST_BARS = 96;

function DayForm({
  dates,
  view,
  done,
}: {
  dates: Field[];
  view: CollectionView;
  done: (days: CollectionView["days"]) => void;
}) {
  const [wrong, setWrong] = useState(false);
  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const [from, to] = ["from", "to"].map((part) => String(form.get(part) ?? ""));
        if (from && to && from > to) return setWrong(true);
        const field = String(form.get("field") ?? dates[0].name);
        done(from || to ? { field, ...(from && { from }), ...(to && { to }) } : null);
      }}
    >
      {dates.length > 1 && (
        <label>
          Date
          <select name="field" defaultValue={view.days?.field ?? dates[0].name}>
            {dates.map(({ name }) => (
              <option key={name} value={name}>
                {fieldWord(name)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        From
        <input type="date" name="from" defaultValue={view.days?.from} />
      </label>
      <label>
        To
        <input type="date" name="to" defaultValue={view.days?.to} />
      </label>
      {wrong && <p role="alert">The first day is after the last one.</p>}
      <Button size="row" type="submit">
        Show these days
      </Button>
    </form>
  );
}

/** The days in view: the range, whole steps with arrows, and every item along time. */
export function DaysTool({
  id,
  fields,
  view,
  show,
  today,
}: {
  id: string;
  fields: Field[];
  view: CollectionView;
  show: Show;
  today: string;
}) {
  const dates = fields.filter(isDate);
  const field = dates.find(({ name }) => name === view.days?.field) ?? dates[0];
  const groups = useCollectionRead<CollectionGroups>(
    "collections/groups",
    field && {
      id,
      ...chosen({ ...view, days: null }, fields),
      by: { field: field.name, bucket: "month" },
      measure: { op: "count" },
      small: true,
    }
  );
  if (!field) return null;
  const all = groups.state === "live" && !groups.value.cut ? groups.value : null;
  const months = (all && timeline(all.groups, "month", { op: "count" })) ?? [];
  const step = months.length > MOST_BARS ? "year" : "month";
  const bars =
    step === "month" ? months : ((all && timeline(all.groups, "year", { op: "count" })) ?? []);
  const shown = bars.length <= MOST_BARS * 2 ? bars : [];
  const most = Math.max(1, ...shown.map(({ rows }) => rows));
  const days = view.days;
  const whole = days && stepOf(days);
  const go = (span: { from: string; to: string }) => show({ days: { field: field.name, ...span } });
  const newest = months.at(-1)?.key;
  /** A new step holds the last day in view, or the newest item when all are shown. */
  const around = days?.to ?? days?.from ?? (newest && newest < today ? newest : today);
  const said =
    days?.from || days?.to
      ? days.from === days.to
        ? wholeDay(days.from!)
        : whole === "month" || whole === "year"
          ? stepWord(days.from!, whole, "long")
          : days.from && days.to
            ? `${wholeDay(days.from)} to ${wholeDay(days.to)}`
            : days.from
              ? `From ${wholeDay(days.from)}`
              : `Up to ${wholeDay(days.to!)}`
      : "All dates";
  const arrow = (back: boolean) => (
    <button
      type="button"
      className={styles.arrow}
      disabled={!whole}
      aria-label={back ? "Earlier" : "Later"}
      onClick={() =>
        whole && go((back ? spanBefore : spanAfter)({ from: days.from!, to: days.to! }, whole))
      }
    >
      <svg width="8" height="13" viewBox="0 0 8 12" aria-hidden="true">
        <path d={back ? "M6.5 1l-5 5 5 5" : "M1.5 1l5 5-5 5"} />
      </svg>
    </button>
  );
  return (
    <section className={styles.days} aria-label={`Days, by ${fieldWord(field.name).toLowerCase()}`}>
      <div className={styles.daysLine}>
        {arrow(true)}
        <Drop
          className={styles.range}
          label={
            <>
              {said} <Down />
            </>
          }
        >
          {(leave) => (
            <DayForm
              dates={dates}
              view={view}
              done={(next) => {
                leave();
                show({ days: next });
              }}
            />
          )}
        </Drop>
        {arrow(false)}
        <div className={styles.steps} role="group" aria-label="How much time">
          <button type="button" aria-pressed={!days} onClick={() => show({ days: null })}>
            All
          </button>
          {STEPS.map(([each, word]) => (
            <button
              key={each}
              type="button"
              aria-pressed={whole === each}
              onClick={() => go(spanAt(around, each))}
            >
              {word}
            </button>
          ))}
        </div>
      </div>
      {/* Its room stays while it loads; files give no such groups, and then it takes none. */}
      {(groups.state === "loading" || shown.length > 0) && (
        <div className={styles.strip}>
          {shown.map(({ key, rows }) => {
            const span = spanAt(key, step);
            const inside =
              !days || ((!days.to || span.from <= days.to) && (!days.from || span.to >= days.from));
            return (
              <button
                key={key}
                type="button"
                data-outside={inside ? undefined : ""}
                aria-label={`${stepWord(key, step)}: ${itemsWord(rows)}`}
                title={`${stepWord(key, step)}: ${itemsWord(rows)}`}
                // One stop for the keyboard: the steps and the range above reach every day.
                tabIndex={-1}
                onClick={() => go(span)}
              >
                <i style={{ height: rows ? `max(2px, ${(rows / most) * 100}%)` : 0 }} />
              </button>
            );
          })}
        </div>
      )}
      {days && isTimed(field) && (
        <p className={styles.aside}>
          The table goes by the day that is written. A bar can give another number, because it needs
          the time zone of each time.
        </p>
      )}
    </section>
  );
}
