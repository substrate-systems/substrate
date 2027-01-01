"use client";

import { type CSSProperties, useRef, useState } from "react";
import type {
  CollectionFields,
  CollectionGroups,
  CollectionNumber,
  Refused,
} from "@/lib/exomem-hosted/cloud-collections";
import { barsOf, strokes } from "./chart-shapes";
import { type Show, useCollectionRead, useKinds } from "./collection-state";
import { Way } from "./collection-table";
import {
  asFilters,
  chosen,
  type ChartKind,
  type CollectionView,
  type Field,
  fieldWord,
  type Filter,
  firstChart,
  firstGroup,
  type Group,
  groupable,
  currenciesOf,
  isCurrency,
  isDate,
  isNumber,
  isTimed,
  type Measure,
  needsCurrency,
  spanAt,
  type Step,
  stepsOf,
  timeline,
  unfit,
  withFilters,
  within,
} from "./collection-view";
import {
  averageWord,
  itemsWord,
  measureWord,
  numberWord,
  stepWord,
  valueWords,
} from "./collection-words";
import { count } from "./home-format";
import { Grey } from "./home-placeholders";
import { OutOfReach, StillLoading } from "./library-parts";
import library from "./home-library.module.css";
import styles from "./home-collections.module.css";

const KINDS: readonly [ChartKind, string, string][] = [
  ["number", "One number", ""],
  ["bars", "Bars", "M4 16V9M10 16V4M16 16v-4"],
  ["ranked", "Ranked bars", "M3 5h14M3 10h9M3 15h5"],
  ["line", "Line", "M3 14l4-4 4 2 6-7"],
];
const RANKED = 12;

/** One group or step as it is drawn. */
type Mark = {
  key: string;
  label: string;
  value: number | null;
  /** The view with just its rows, or null where that takes more filters than there can be. */
  next: Partial<CollectionView> | null;
};
/** A number of the chart as a person reads it. */
type Say = (value: number | null) => string;

const sayFor =
  (measure: Measure, field?: Field): Say =>
  (value) =>
    value === null
      ? "no number"
      : `${(measure.op === "avg" ? averageWord : numberWord)(value)}${field?.unit ? ` ${field.unit}` : ""}`;

/** Why the memory gives no groups, where the reader can change that. */
const WHY: Partial<Record<Refused["refused"], string>> = {
  too_many: "These are too many groups to draw. Choose longer steps, fewer days or another group.",
  too_long: "Your memory needs too long to count this. Choose fewer days or another group.",
  no_field: "These filters name something that is not here. Take them away to see a chart.",
};

/** What the memory is asked for, or null where it has no such question. */
function question(
  id: string,
  view: CollectionView,
  fields: readonly Field[],
  by: Field,
  measure: Measure,
  bucket: "day" | "week" | "month" | null,
  plain: boolean
) {
  if (plain && (bucket || measure.op !== "count")) return null;
  return {
    id,
    ...chosen(view, fields),
    by: { field: by.name, ...(bucket && { bucket }) },
    measure,
    ...(plain && { plain }),
  };
}

export function Chart({
  id,
  about,
  view,
  show,
}: {
  id: string;
  about: CollectionFields;
  view: CollectionView;
  show: Show;
}) {
  const { fields } = about;
  const named = view.by === undefined ? firstGroup(about) : view.by;
  const by = fields.find((field) => field.name === named && groupable(field)) ?? null;
  const measured =
    view.measure.op === "count"
      ? undefined
      : fields.find(
          (field) => isNumber(field) && "field" in view.measure && field.name === view.measure.field
        );
  const amounts = fields.filter(isNumber);
  const currencies = amounts.length > 0 ? fields.filter((field) => isCurrency(field)) : [];
  // Two are asked for how many they hold. Any more wait for a choice, as where Home cannot know.
  const kinds = [useKinds(id, currencies[0]), useKinds(id, currencies[1])];
  /** The currencies that have to be chosen before this amount can be added or compared. */
  const open = (amount: Field) =>
    currenciesOf(amount, fields).filter((currency) =>
      needsCurrency(currency, kinds[currencies.indexOf(currency)] ?? null, view.filters)
    );
  const waiting = currencies.filter((each) => amounts.some((field) => open(field).includes(each)));
  const measure: Measure = measured && open(measured).length === 0 ? view.measure : { op: "count" };
  const say = sayFor(measure, measure.op === "count" ? undefined : measured);
  const steps = stepsOf(measure);
  const step: Step = view.step && steps.includes(view.step) ? view.step : "month";
  const bucket = by && isDate(by) ? (step === "year" ? "month" : step) : null;

  // The typed question takes the days of a field with times only where it groups by them.
  const timed = isTimed(fields.find(({ name }) => name === view.days?.field));
  const plainOnly = Boolean(by && view.days && timed && view.days.field !== by.name);
  const typed = useCollectionRead<CollectionGroups>(
    "collections/groups",
    by && !plainOnly ? question(id, view, fields, by, measure, bucket, false) : null
  );
  const byName = plainOnly || (typed.state === "refused" && typed.why === "plain_only");
  const simple = by && byName ? question(id, view, fields, by, measure, bucket, true) : null;
  const plain = useCollectionRead<CollectionGroups>("collections/groups", simple);
  const number = useCollectionRead<CollectionNumber>(
    "collections/number",
    by ? null : { id, ...chosen(view, fields), measure }
  );
  const read = byName ? plain : typed;

  const points =
    by && isDate(by) && read.state === "live" ? timeline(read.value.groups, step, measure) : null;
  const ours = view.days?.field === by?.name ? view.days : null;
  // The days of another field go on as filters, or the table would show more than the bar.
  const filters = withFilters(view.filters, view.days && !ours ? asFilters(view.days) : []);
  const counted = measure.op === "count" ? "count" : `${measure.op}:${measure.field}`;
  const offered = by && byName ? [] : amounts.filter((field) => open(field).length === 0);
  const marks: Mark[] =
    !by || read.state !== "live"
      ? []
      : isDate(by)
        ? (points ?? []).map(({ key, measured: value }) => ({
            key,
            label: stepWord(key, step),
            value,
            next: filters && {
              filters,
              days: { field: by.name, ...within(spanAt(key, step), ours) },
            },
          }))
        : categoryMarks(read.value.groups, by, view.filters);
  const kind =
    view.chart && unfit(view.chart, by, marks) === null ? view.chart : firstChart(by, marks);
  /** The kind that a person asked for and that did not fit. Once it fits, there is nothing to say. */
  const [refused, setRefused] = useState<ChartKind | null>(null);
  const why = refused && unfit(refused, by, marks);

  return (
    <section className={styles.chart} aria-label="Chart">
      <div className={styles.sentence}>
        <label>
          <span className="sr-only">What to count</span>
          <select
            value={counted}
            onChange={({ target }) => {
              const [op, ...rest] = target.value.split(":");
              show({
                chart: null,
                measure: op === "count" ? { op } : ({ op, field: rest.join(":") } as Measure),
              });
            }}
          >
            <option value="count">Number of items</option>
            {/* What is in force stays in the list, also where nothing else of its kind is offered. */}
            {measure.op !== "count" && !offered.some(({ name }) => name === measure.field) && (
              <option value={counted}>{measureWord(measure)}</option>
            )}
            {offered.flatMap((field) =>
              (["sum", "avg", "min", "max"] as const).map((op) => (
                <option key={`${op}:${field.name}`} value={`${op}:${field.name}`}>
                  {measureWord({ op, field: field.name })}
                </option>
              ))
            )}
          </select>
        </label>
        <label>
          <span className="sr-only">How to group it</span>
          <select
            value={by?.name ?? ""}
            onChange={({ target }) => show({ by: target.value || null, chart: null })}
          >
            <option value="">in all</option>
            {fields.filter(groupable).map((field) => (
              <option key={field.name} value={field.name}>
                by {fieldWord(field.name).toLowerCase()}
              </option>
            ))}
          </select>
        </label>
        {by && isDate(by) && (
          <label>
            <span className="sr-only">How long each step is</span>
            <select
              value={step}
              onChange={({ target }) =>
                show({ step: steps.find((each) => each === target.value), chart: null })
              }
            >
              {steps.map((each) => (
                <option key={each} value={each}>
                  each {each}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <div className={styles.kinds}>
        <p role="status">
          {why && `${KINDS.find(([each]) => each === refused)![1]}: ${why.toLowerCase()}.`}
        </p>
        <div role="group" aria-label="Show as">
          {KINDS.map(([each, word, path]) => {
            const reason = unfit(each, by, marks);
            return (
              <button
                key={each}
                type="button"
                aria-pressed={kind === each}
                aria-disabled={reason ? true : undefined}
                aria-label={reason ? `${word}. ${reason}` : word}
                title={reason ? `${word}: ${reason.toLowerCase()}` : word}
                onClick={() => {
                  setRefused(reason ? each : null);
                  if (!reason) show({ chart: each });
                }}
              >
                {path ? (
                  <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                    <path d={path} data-thick={each === "line" ? undefined : ""} />
                  </svg>
                ) : (
                  "42"
                )}
              </button>
            );
          })}
        </div>
      </div>
      {waiting.length > 0 && (
        <p className={styles.aside}>
          {offered.length > 0 ? "Some amounts" : "Amounts"} wait for one{" "}
          {waiting.map(({ name }) => fieldWord(name).toLowerCase()).join(" and one ")}. Choose it in
          Filter.
        </p>
      )}
      {!by ? (
        <OneNumber read={number} measure={measure} say={say} />
      ) : byName && !simple ? (
        <p className={library.empty}>
          Your memory can count these items by a name, and not by time or as a sum. Choose another
          group{view.filters.length > 0 || view.days ? ", or take a filter away" : ""}.
        </p>
      ) : read.state === "loading" ? (
        <>
          <StillLoading />
          <Grey className={styles.greyChart}>
            {[44, 70, 58, 92, 64, 38, 50].map((height, bar) => (
              <i key={bar} style={{ height: `${height}%` }} />
            ))}
          </Grey>
        </>
      ) : read.state === "refused" && WHY[read.why] ? (
        <p className={library.empty}>{WHY[read.why]}</p>
      ) : read.state !== "live" ? (
        <OutOfReach what="This chart" again={read.again} />
      ) : read.value.cut ? (
        <p className={library.empty}>
          Your memory gives only a part of these groups, so a chart would be wrong. Group by
          something with fewer values, or filter first.
        </p>
      ) : isDate(by) && !points ? (
        <p className={library.empty}>These are too many steps to draw. Choose a longer one.</p>
      ) : marks.length === 0 ? (
        <p className={library.empty}>There is nothing to draw here.</p>
      ) : kind === "ranked" ? (
        <Ranked key={JSON.stringify([by.name, measure])} marks={marks} say={say} show={show} />
      ) : kind === "line" ? (
        <Lines marks={marks} say={say} what={measureWord(measure)} show={show} />
      ) : (
        <Bars marks={marks} say={say} show={show} days={points !== null} />
      )}
      {points && read.state === "live" && read.value.undated > 0 && (
        <p className={styles.aside}>
          {view.filters.length > 0 || view.days ? "In the whole collection, " : ""}
          {itemsWord(read.value.undated)} {read.value.undated === 1 ? "has" : "have"} no day in “
          {fieldWord(by!.name)}”, so {read.value.undated === 1 ? "it is" : "they are"} not drawn.
          {isTimed(by!) &&
            " A time without its time zone counts among them, and the table can have it under the day that is written."}
        </p>
      )}
    </section>
  );
}

function categoryMarks(groups: readonly Group[], by: Field, filters: Filter[]): Mark[] {
  const words = valueWords(
    groups.map(({ value }) => value),
    by
  );
  return groups.map(({ value, measured }, place) => {
    const filter: Filter =
      value === null || value === ""
        ? { field: by.name, op: "missing" }
        : { field: by.name, op: "eq", value };
    const narrowed = withFilters(filters, [filter]);
    return {
      key: JSON.stringify(value),
      label: words[place],
      value: measured,
      next: narrowed && { filters: narrowed },
    };
  });
}

function OneNumber({
  read,
  measure,
  say,
}: {
  read: ReturnType<typeof useCollectionRead<CollectionNumber>>;
  measure: Measure;
  say: Say;
}) {
  if (read.state === "loading")
    return (
      <>
        <StillLoading />
        <Grey className={styles.greyNumber}>
          <i />
        </Grey>
      </>
    );
  if (read.state === "refused" && WHY[read.why])
    return <p className={library.empty}>{WHY[read.why]}</p>;
  if (read.state !== "live") return <OutOfReach what="This number" again={read.again} />;
  const { value, held, total } = read.value;
  return (
    <div className={styles.one}>
      <b>{say(value)}</b>
      <span>
        {measure.op === "count"
          ? total === 1
            ? "item"
            : "items"
          : `${measureWord(measure)}, from ${held < total ? `the ${count(held)} of ${itemsWord(total)} that ${held === 1 ? "holds" : "hold"} a number` : itemsWord(held)}`}
      </span>
    </div>
  );
}

type DrawnProps = { marks: Mark[]; say: Say; show: Show };

/** What a bar says and does. It opens nothing where its rows would take too many filters. */
const press = ({ label, value, next }: Mark, say: Say, show: Show) => ({
  type: "button" as const,
  disabled: next === null,
  "aria-label": `${label}: ${say(value)}.${next ? " Show these items" : ""}`,
  onClick: () => next && show({ as: "table", ...next }),
});

/** Which of the days under the bars have room: on a wide page, and on a phone. */
function roomFor(place: number, all: number, long: boolean) {
  const wide = Math.ceil(all / (long ? 7 : 9));
  const narrow = wide * Math.ceil(all / wide / (long ? 3 : 4));
  const left = (all - place) / all;
  return {
    wide: place % wide === 0 && left > (long ? 0.1 : 0.07),
    narrow: place % narrow === 0 && left > (long ? 0.26 : 0.17),
  };
}

function Bars({ marks, say, show, days }: DrawnProps & { days: boolean }) {
  const { zero, bars } = barsOf(marks.map(({ value }) => value));
  const few = marks.length <= 14;
  const long = marks.some(({ label }) => label.length > 8);
  return (
    <ol
      className={styles.bars}
      data-many={few ? undefined : ""}
      data-names={days ? undefined : ""}
      style={{ "--zero": `${zero}%` } as CSSProperties}
    >
      {marks.map((mark, place) => {
        const { key, label, value } = mark;
        const { from, long: height } = bars[place];
        const room = days ? roomFor(place, marks.length, long) : { wide: true, narrow: true };
        return (
          <li key={key}>
            <button {...press(mark, say, show)} title={few ? undefined : `${label}: ${say(value)}`}>
              <span>
                {few && (
                  <em style={{ bottom: `${from + height}%` }}>
                    {value === null ? "" : say(value)}
                  </em>
                )}
                <i style={{ bottom: `${from}%`, height: `${height}%` }} />
              </span>
              <small data-wide={room.narrow ? undefined : ""}>{room.wide ? label : ""}</small>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

function Ranked({ marks, say, show }: DrawnProps) {
  const [from, setFrom] = useState(0);
  const { bars } = barsOf(marks.map(({ value }) => value));
  const part = marks.slice(from, from + RANKED);
  return (
    <>
      <ol className={styles.ranked} start={from + 1}>
        {part.map((mark, place) => (
          <li key={mark.key}>
            <button {...press(mark, say, show)}>
              <span>{mark.label}</span>
              <span>
                <i
                  style={{
                    left: `${bars[from + place].from}%`,
                    width: `${bars[from + place].long}%`,
                  }}
                />
              </span>
              <em>{say(mark.value)}</em>
            </button>
          </li>
        ))}
      </ol>
      {marks.length > RANKED && (
        <nav className={library.pager} aria-label="Pages of this chart">
          <button
            type="button"
            aria-label="Previous bars"
            disabled={from === 0}
            onClick={() => setFrom(from - RANKED)}
          >
            <Way back />
          </button>
          <span aria-current="page">{count(from / RANKED + 1)}</span>
          <button
            type="button"
            aria-label="Next bars"
            disabled={from + RANKED >= marks.length}
            onClick={() => setFrom(from + RANKED)}
          >
            <Way />
          </button>
          <span className={library.small}>
            {count(from + 1)} to {count(from + part.length)} of {count(marks.length)}
          </span>
        </nav>
      )}
    </>
  );
}

const high = (values: number[]) => values.reduce((most, value) => Math.max(most, value), -Infinity);
const WIDE = 1000;
const HIGH = 240;

/** So near to the step that shows, a second tap opens it: a finger does not meet one step twice. */
const NEAR = 24;

function Lines({ marks, say, what, show }: DrawnProps & { what: string }) {
  const [at, setAt] = useState<number | null>(null);
  const values = marks.flatMap(({ value }) => (value === null ? [] : [value]));
  const bottom = values.reduce((least, value) => Math.min(least, value), 0);
  const top = Math.max(0, high(values));
  const x = (place: number) =>
    marks.length === 1 ? WIDE / 2 : (place / (marks.length - 1)) * WIDE;
  const y = (value: number) => HIGH - ((value - bottom) / (top - bottom || 1)) * (HIGH - 8) - 4;
  const near = at === null ? null : marks[at];
  const drawn = strokes(
    marks.map(({ value }) => value),
    x,
    y
  );
  const [touched, setTouched] = useState(false);
  /** The step that showed when a finger came down: only what a person has seen opens. */
  const before = useRef<number | null>(null);
  const place = (clientX: number, box: DOMRect) =>
    Math.min(
      marks.length - 1,
      Math.max(0, Math.round(((clientX - box.left) / box.width) * (marks.length - 1)))
    );
  const ends = [marks[0], marks[Math.floor(marks.length / 2)], marks[marks.length - 1]];
  return (
    <div className={styles.line}>
      <p role="status">
        {near
          ? `${near.label}: ${say(near.value)}${touched && near.next ? ". Tap again to open" : ""}`
          : values.length > 0 && `Highest: ${say(high(values))}`}
      </p>
      {/* The arrows go along the line, as a pointer does; Enter opens the step. */}
      <button
        type="button"
        aria-label={`${what}, ${marks[0].label} to ${marks[marks.length - 1].label}. Left and right go along the line, Enter shows the items of a step`}
        onPointerDown={({ pointerType }) => {
          setTouched(pointerType === "touch");
          before.current = at;
        }}
        onPointerMove={({ clientX, currentTarget }) =>
          setAt(place(clientX, currentTarget.getBoundingClientRect()))
        }
        // A finger leaves with each tap, and what it chose stays.
        onPointerLeave={({ pointerType }) => pointerType !== "touch" && setAt(null)}
        onBlur={() => setAt(null)}
        onKeyDown={(event) => {
          const move = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
          if (!move) return;
          event.preventDefault();
          setTouched(false);
          setAt(
            Math.min(marks.length - 1, Math.max(0, (at ?? (move > 0 ? -1 : marks.length)) + move))
          );
        }}
        onClick={({ clientX, currentTarget, detail }) => {
          const box = currentTarget.getBoundingClientRect();
          // The keyboard opens the step that shows, and a mouse the one under it.
          let step = detail === 0 ? at : place(clientX, box);
          if (touched && detail > 0) {
            const held = before.current;
            const again =
              held !== null && Math.abs(box.left + (x(held) / WIDE) * box.width - clientX) <= NEAR;
            setAt(again ? held : step);
            if (!again) return;
            step = held;
          }
          const next = step === null ? null : marks[step].next;
          if (next) show({ as: "table", ...next });
        }}
      >
        <svg viewBox={`0 0 ${WIDE} ${HIGH}`} preserveAspectRatio="none" aria-hidden="true">
          <path data-base="" d={`M0 ${y(0)}H${WIDE}`} />
          <path d={drawn.line} />
          <path data-points="" d={drawn.points} />
        </svg>
        {near && near.value !== null && (
          <i
            style={{ left: `${(x(at!) / WIDE) * 100}%`, top: `${(y(near.value) / HIGH) * 100}%` }}
          />
        )}
      </button>
      <div className={styles.ends} aria-hidden="true">
        {(marks.length > 2 ? ends : marks).map(({ key, label }) => (
          <span key={key}>{label}</span>
        ))}
      </div>
    </div>
  );
}

/** A card's own small chart: the first one that the collection would open with. */
export function SmallChart({ id, about }: { id: string; about: CollectionFields }) {
  const name = firstGroup(about);
  const by = about.fields.find((field) => field.name === name);
  const date = isDate(by);
  const typed = useCollectionRead<CollectionGroups>(
    "collections/groups",
    by
      ? {
          id,
          by: { field: by.name, ...(date && { bucket: "month" }) },
          measure: { op: "count" },
          small: true,
        }
      : null,
    { refresh: false }
  );
  const byName = typed.state === "refused" && typed.why === "plain_only";
  const plain = useCollectionRead<CollectionGroups>(
    "collections/groups",
    by && byName && !date
      ? { id, by: { field: by.name }, measure: { op: "count" }, plain: true }
      : null,
    { refresh: false }
  );
  const read = byName ? plain : typed;
  if (!by || read.state !== "live" || read.value.cut) return null;
  let values = read.value.groups.map(({ rows }) => rows);
  if (date) {
    const months = timeline(read.value.groups, "month", { op: "count" }) ?? [];
    const all = months.length > 24 ? timeline(read.value.groups, "year", { op: "count" }) : months;
    values = (all ?? []).slice(-24).map(({ rows }) => rows);
  } else values = values.sort((a, b) => b - a).slice(0, 5);
  const most = Math.max(...values, 1);
  return (
    <span className={date ? styles.smallBars : styles.smallRanked}>
      {values.map((value, place) => (
        <i key={place} style={{ [date ? "height" : "width"]: `${(value / most) * 100}%` }} />
      ))}
    </span>
  );
}
