"use client";

import Link from "next/link";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import type { RowsPage } from "./collection-reads";
import { type Show, useCollectionRead } from "./collection-state";
import { Drop } from "./collection-tools";
import {
  chosen,
  type CollectionView,
  collectionHref,
  columnsOf,
  type Field,
  fieldWord,
  isDate,
  isNumber,
  orderOf,
  PAGE_SIZES,
  type Row,
  valueIn,
} from "./collection-view";
import { itemsWord, valueWord } from "./collection-words";
import { count } from "./home-format";
import { Grey, Line } from "./home-placeholders";
import { useHome } from "./home-provider";
import { OutOfReach, StillLoading } from "./library-parts";
import { behindHash } from "./library-name";
import { useLibraryPlace } from "./library-place";
import library from "./home-library.module.css";
import styles from "./home-collections.module.css";

type About = { fields: Field[]; key: string[] };

/** The rows of a view, with the columns that stand in the table and no others. */
export const rowsBody = (
  of: "collections" | "plans",
  id: string,
  view: CollectionView,
  about: About
) => {
  const sort = orderOf(about, of, view);
  return {
    of,
    id,
    ...chosen(view, about.fields),
    ...(sort && { sort }),
    columns: columnsOf(about, of, view.columns).map(({ name }) => name),
    limit: view.size,
  };
};

/** Grey in the shape of a table. */
export function TablePlaceholder({ first }: { first?: boolean }) {
  return (
    <Grey first={first} className={styles.greyTable}>
      {[280, 220, 250, 190, 260, 230, 200, 240].map((width, row) => (
        <span key={row}>
          <Line width={width} />
          <Line width={90} />
          <Line width={70} />
        </span>
      ))}
    </Grey>
  );
}

/** As many as one question to the memory names, the one of the name among them. */
const MOST_COLUMNS = 63;

const headWord = (field: Field) =>
  field.unit ? `${fieldWord(field.name)}, ${field.unit}` : fieldWord(field.name);

/** The room that a column needs: a day, a time and a number need the same in every row. */
const roomOf = (field: Field, place: number, phone: boolean): number => {
  if (place === 0) return 96;
  if (!isDate(field) && !isNumber(field)) return phone ? 72 : 80;
  const least = phone ? 88 : field.type === "datetime" ? 152 : isDate(field) ? 106 : 96;
  // Its head, with the sign of the order, in letters of 8 pixels.
  return Math.max(least, Math.min(phone ? 110 : 150, (headWord(field).length + 2) * 8));
};
const ROOM_BETWEEN = 18;
const roomOfAll = (columns: Field[]) =>
  columns.reduce((all, field, place) => all + roomOf(field, place, false) + ROOM_BETWEEN, 0);
const widths = (columns: Field[], phone = false) =>
  columns
    .map((field, place) => {
      const room = `${roomOf(field, place, phone)}px`;
      if (place > 0 && (isDate(field) || isNumber(field)))
        return phone ? `minmax(88px, ${room})` : room;
      const short = field.type === "enum" || field.type === "boolean";
      // On a narrow phone the name gives way: a number that is cut reads as another number.
      // 200 pixels hold two columns of 88 and the two gaps of 12 before them.
      const least = phone && place === 0 ? `min(${room}, 100% - 200px)` : room;
      return `minmax(${least}, ${place === 0 ? 2.2 : short ? 1.25 : 1.5}fr)`;
    })
    .join(" ");

function Columns({ of, about, view, show }: Omit<TableProps, "id" | "heading">) {
  const [name, ...rest] = columnsOf(about, of, view.columns);
  const shown = rest.map((field) => field.name);
  return (
    <Drop label="Columns" className={styles.link}>
      {() => (
        <fieldset className={styles.form}>
          <legend className="sr-only">Columns of the table</legend>
          {about.fields
            .filter((field) => field.name !== name?.name)
            .map((field) => (
              <label key={field.name} className={styles.check}>
                <input
                  type="checkbox"
                  checked={shown.includes(field.name)}
                  disabled={shown.length >= MOST_COLUMNS && !shown.includes(field.name)}
                  onChange={({ target }) =>
                    show({
                      columns: target.checked
                        ? [...shown, field.name]
                        : shown.filter((each) => each !== field.name),
                    })
                  }
                />
                {fieldWord(field.name)}
              </label>
            ))}
        </fieldset>
      )}
    </Drop>
  );
}

/** Where a page begins, and how many rows stand before it: pages are not equally long. */
type Mark = { at: string; first: number };

type TableProps = {
  of: "collections" | "plans";
  id: string;
  about: About;
  view: CollectionView;
  show: Show;
  /** Over the table, as where a chart stands above it. */
  heading?: string;
};

/** A table whose pages begin again with each new question, so that they never mix two of them. */
export function RowsTable({ of, id, about, view, show, heading }: TableProps) {
  const { clock, library: store } = useHome();
  const body = rowsBody(of, id, view, about);
  const question = JSON.stringify(body);
  const [marks, setMarks] = useLibraryPlace<Mark[]>(`marks ${question}`, []);
  /** The question whose rows changed while a later page was open. */
  const [changedAt, setChangedAt] = useState<string | null>(null);
  const changed = changedAt === question;
  const mark = marks.at(-1);
  const read = useCollectionRead<RowsPage>(
    "collections/page",
    { ...body, ...(mark && { continuation: mark.at }) },
    { refresh: marks.length === 0 }
  );
  const box = useRef<HTMLDivElement>(null);
  const turn = (to: Mark[]) => {
    setMarks(to);
    setChangedAt(null);
    box.current?.focus({ preventScroll: true });
    box.current?.scrollIntoView({ block: "start" });
  };
  // The mark belongs to an older state of the collection: the pages begin again.
  const old = read.state === "refused" && read.why === "changed" && marks.length > 0;
  if (old) {
    setMarks([]);
    setChangedAt(question);
  }
  useEffect(() => {
    if (changed) store.load("collections/page", body, true);
    // Only the moment of the change reads the first page again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changed]);
  const columns = columnsOf(about, of, view.columns);
  const order = orderOf(about, of, view);
  const page = read.state === "live" ? read.value : null;
  const loading = read.state === "loading" || old;
  const first = mark?.first ?? 0;
  const next = page && page.rows.length > 0 ? page.continuation : null;
  const narrowed = view.filters.length > 0 || Boolean(view.days);
  return (
    <div
      ref={box}
      className={styles.tableBox}
      role="region"
      aria-label="Items"
      aria-busy={read.state === "loading"}
      tabIndex={-1}
    >
      <div className={styles.over}>
        {heading && <h2>{heading}</h2>}
        <span role="status">
          {page ? itemsWord(page.total) : ""}
          {changed && ". The collection changed, so the table began again."}
        </span>
        <Columns of={of} about={about} view={view} show={show} />
      </div>
      {/* The heads stay while the rows load, and with them the place of the keyboard. */}
      {(loading || (page && page.rows.length > 0)) && (
        // The rows are grids, which not every browser still reads out as a table by itself.
        <table
          role="table"
          className={styles.table}
          style={
            {
              "--all": widths(columns),
              "--four": widths(columns.slice(0, 4)),
              "--three": widths(columns.slice(0, 3), true),
              "--least": `${roomOfAll(columns)}px`,
            } as CSSProperties
          }
        >
          <thead role="rowgroup">
            <tr role="row">
              {columns.map((field) => {
                const sorted = order?.field === field.name;
                const plain = field.type === "array" || field.type === "object";
                const face = headWord(field);
                return (
                  <th
                    key={field.name}
                    role="columnheader"
                    scope="col"
                    data-right={isNumber(field) || isDate(field) ? "" : undefined}
                    aria-sort={sorted ? (order.descending ? "descending" : "ascending") : undefined}
                    title={[face, field.description].filter(Boolean).join(". ")}
                  >
                    {plain ? (
                      face
                    ) : (
                      <button
                        type="button"
                        onClick={() =>
                          show({
                            // The newest day first, and every other column from its beginning.
                            sort: {
                              field: field.name,
                              descending: sorted ? !order.descending : isDate(field),
                            },
                          })
                        }
                      >
                        {face}
                        {sorted && <span aria-hidden="true">{order.descending ? " ↓" : " ↑"}</span>}
                      </button>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          {page && !loading && (
            <tbody role="rowgroup">
              {page.rows.map((row, place) => (
                <TableRow
                  key={row.id ?? place}
                  row={row}
                  columns={columns}
                  href={row.id && collectionHref(of, `${id}/${row.id}`)}
                  timeZone={clock.timeZone}
                  open={() =>
                    store.follow({
                      of,
                      id,
                      body,
                      first,
                      total: page.total,
                      ids: page.rows.map((each) => each.id),
                      next,
                      from: behindHash(),
                    })
                  }
                />
              ))}
            </tbody>
          )}
        </table>
      )}
      {loading ? (
        <>
          <StillLoading />
          <TablePlaceholder />
        </>
      ) : read.state === "refused" && read.why === "absent" ? (
        <p className={library.empty}>This could not be found in your memory.</p>
      ) : read.state === "refused" &&
        (read.why === "no_field" || (read.why === "too_long" && (narrowed || order !== null))) ? (
        <p className={library.empty}>
          {read.why === "no_field"
            ? "These filters or this order name something that is not here."
            : "Your memory needs too long for this order or these filters."}{" "}
          <button
            type="button"
            className={styles.link}
            onClick={() =>
              show({
                filters: [],
                days: null,
                sort: read.why === "no_field" ? undefined : null,
              })
            }
          >
            Show all items
          </button>
        </p>
      ) : read.state !== "live" ? (
        <OutOfReach what="These items" again={read.again} />
      ) : page!.rows.length === 0 ? (
        <p className={library.empty}>
          {narrowed ? "Nothing matches these filters and days." : "Nothing is saved here yet."}
        </p>
      ) : null}
      {(marks.length > 0 || next) && (
        <nav className={library.pager} aria-label="Pages of this table">
          <button
            type="button"
            aria-label="Previous page"
            disabled={marks.length === 0}
            onClick={() => turn(marks.slice(0, -1))}
          >
            <Way back />
          </button>
          <span aria-current="page">{count(marks.length + 1)}</span>
          <button
            type="button"
            aria-label="Next page"
            disabled={!next}
            onClick={() => next && turn([...marks, { at: next, first: first + page!.rows.length }])}
          >
            <Way />
          </button>
          {page && page.rows.length > 0 && (
            <span className={library.small}>
              {count(first + 1)} to {count(first + page.rows.length)} of {count(page.total)}
            </span>
          )}
        </nav>
      )}
      {page && page.total > PAGE_SIZES[0] && (
        <label className={styles.size}>
          Items on a page
          <select
            value={view.size}
            onChange={({ target }) =>
              show({ size: PAGE_SIZES.find((size) => String(size) === target.value) })
            }
          >
            {PAGE_SIZES.map((size) => (
              <option key={size}>{size}</option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

export function Way({ back = false }: { back?: boolean }) {
  return (
    <svg className={styles.way} width="9" height="14" viewBox="0 0 8 12" aria-hidden="true">
      <path d={back ? "M6.5 1l-5 5 5 5" : "M1.5 1l5 5-5 5"} />
    </svg>
  );
}

function TableRow({
  row,
  columns,
  href,
  timeZone,
  open,
}: {
  row: Row;
  columns: Field[];
  href: string | null;
  timeZone?: string;
  open: () => void;
}) {
  return (
    <tr role="row">
      {columns.map((field, place) => {
        const word = valueWord(
          valueIn(row, field.name),
          isNumber(field) ? { ...field, unit: null } : field,
          {
            short: true,
            timeZone,
          }
        );
        const right = isNumber(field) || isDate(field) ? "" : undefined;
        return place === 0 ? (
          <th key={field.name} role="rowheader" scope="row" data-right={right}>
            {href ? (
              <Link href={href} prefetch={false} onClick={open}>
                {word || "Without a name"}
              </Link>
            ) : (
              word || "Without a name"
            )}
          </th>
        ) : (
          <td key={field.name} role="cell" data-right={right} title={word || undefined}>
            {word}
          </td>
        );
      })}
    </tr>
  );
}
