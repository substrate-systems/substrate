"use client";

import { type FormEvent, type ReactNode, useCallback, useRef, useState } from "react";
import { Button } from "@/components/exomem/Button";
import { Popover } from "@/components/exomem/Popover";
import { csvOf, fileName, jsonOf, MOST_ROWS, saveFile } from "./collection-file";
import { everyRow, refused } from "./collection-reads";
import { type Show, useCollectionRead, useLeave } from "./collection-state";
import {
  chosen,
  type CollectionView,
  type Field,
  type Filter,
  fieldWord,
  isDate,
  isNumber,
  spanAfter,
  spanAt,
  spanBefore,
  type Step,
  stepOf,
  timeline,
  type Sort,
} from "./collection-view";
import { filterWord, itemsWord, stepWord, valueWord, wholeDay } from "./collection-words";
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
  const described = fields.find((each) => each.name === name);
  // The memory lists no values of a field with fixed words, and a table shows them as plain words,
  // so the reader could not know what to type.
  const words = useCollectionRead<CollectionGroups>(
    "collections/groups",
    id && described?.type === "enum" && !described.values
      ? { id, by: { field: name }, measure: { op: "count" }, plain: true }
      : null
  );
  const field =
    described && words.state === "live" && !words.value.cut
      ? {
          ...described,
          values: words.value.groups.flatMap(({ value }) =>
            typeof value === "string" && value ? [value] : []
          ),
        }
      : described;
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
    if (text) add([{ field: name, op: field.values ? "eq" : "icontains", value: text }]);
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
              {field.values.map((value) => (
                <option key={value} value={value}>
                  {valueWord(value, field)}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            Has
            <input name="value" type="text" autoComplete="off" maxLength={512} />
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
      {(leave) => (
        <FilterForm
          id={id}
          fields={usable}
          add={(filters) => {
            leave();
            show({ filters: [...view.filters, ...filters].slice(0, 16) });
          }}
        />
      )}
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
  if (view.filters.length === 0) return null;
  return (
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
              onClick={() => show({ filters: view.filters.filter((_each, at) => at !== place) })}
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
          <button type="button" className={styles.link} onClick={() => show({ filters: [] })}>
            Clear all
          </button>
        </li>
      )}
    </ul>
  );
}

type Saving =
  | { state: "ready" }
  | { state: "reading"; read: number }
  | { state: "failed"; why: string };

/** The rows of the filter in force, as one file that the browser builds. */
export function ExportTool({
  of,
  id,
  title,
  fields,
  view,
  order,
  total,
}: {
  of: "collections" | "plans";
  id: string;
  title: string;
  fields: Field[];
  view: CollectionView;
  order: Sort | null;
  /** The memory's own number of these rows, null until it is known. */
  total: number | null;
}) {
  const { library } = useHome();
  const [saving, setSaving] = useState<Saving>({ state: "ready" });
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
        },
        (read) => setSaving({ state: "reading", read })
      );
      if (refused(all) && all.refused !== "changed") throw new Error(all.refused);
      if (refused(all) || all.rows.length !== all.total)
        return setSaving({
          state: "failed",
          why: "These items changed while they were read, so no file was made.",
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
      setSaving({ state: "failed", why: "Some items could not be read, so no file was made." });
    }
  };
  return (
    <Drop label="Export">
      {() => (
        <div className={styles.form}>
          {total === null ? (
            <p>Counting the items…</p>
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
                {saving.state === "failed" && `${saving.why} Try again.`}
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
  const months =
    groups.state === "live" && !groups.value.cut
      ? timeline(groups.value.groups, "month", { op: "count" })
      : [];
  const step = months.length > MOST_BARS ? "year" : "month";
  const bars =
    step === "month"
      ? months
      : timeline(groups.state === "live" ? groups.value.groups : [], "year", { op: "count" });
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
    </section>
  );
}
