"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { CollectionFields } from "@/lib/exomem-hosted/cloud-collections";
import { readPage, refused, type RowsPage } from "./collection-reads";
import { useCollectionRead } from "./collection-state";
import { Way } from "./collection-table";
import {
  collectionHref,
  type Field,
  FIRST_VIEW,
  fieldWord,
  LONGEST,
  nameOf,
  writeView,
  valueIn,
} from "./collection-view";
import { valueWord } from "./collection-words";
import { LISTS, useKnownTitle } from "./home-collection";
import { count } from "./home-format";
import { PageHead } from "./home-frame";
import { useHome } from "./home-provider";
import { pageHref } from "./library-kinds";
import { ListPlaceholder, OutOfReach, StillLoading } from "./library-parts";
import { planFields } from "./plan-view";
import library from "./home-library.module.css";
import styles from "./home-collections.module.css";

/** Values that other rows share lead to those rows. */
const shared = (field: Field, value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= LONGEST &&
  (field.type === "enum" || field.type === "link" || Boolean(field.values?.includes(value)));

/** One row: every field that it holds, and the way on through the table that it came from. */
export default function OneRow({
  of,
  id,
  row: rowId,
}: {
  of: "collections" | "plans";
  id: string;
  row: string;
}) {
  const { clock, library: store } = useHome();
  const router = useRouter();
  const about = useCollectionRead<CollectionFields>("collections/fields", { id });
  const read = useCollectionRead<RowsPage>("collections/page", {
    of,
    id,
    filters: [{ field: of === "plans" ? "plan_id" : "record_id", op: "eq", value: rowId }],
    limit: 1,
  });
  const known = useKnownTitle(of, id);
  const [going, setGoing] = useState(false);
  const [stuck, setStuck] = useState<"changed" | "unread" | null>(null);
  const trail = store.trail?.of === of && store.trail.id === id ? store.trail : null;
  const place = trail ? trail.ids.indexOf(rowId) : -1;
  const row = read.state === "live" ? (read.value.rows[0] ?? null) : null;
  const fields =
    of === "plans"
      ? planFields(row ? [row] : [])
      : about.state === "live"
        ? about.value.fields
        : null;
  const name = fields && nameOf({ fields, key: about.state === "live" ? about.value.key : [] });
  const title =
    (row && name && valueWord(valueIn(row, name.name), name, { timeZone: clock.timeZone })) ||
    (row ? "Without a name" : "Item");
  const loading = read.state === "loading" || (of === "collections" && about.state === "loading");
  const failed = [about, read].find(
    (each) => each.state === "failed" || (each.state === "refused" && each.why !== "absent")
  );

  const go = (to: string | null) =>
    to && router.push(collectionHref(of, `${id}/${to}`), { scroll: false });
  /** Past the end of the table's page, its next page is read first. */
  const on = async () => {
    if (!trail || going) return;
    if (place < trail.ids.length - 1) return go(trail.ids[place + 1]);
    setGoing(true);
    try {
      const part = await readPage(store.ask, { ...trail.body, continuation: trail.next });
      if (refused(part) && part.refused !== "changed") setStuck("unread");
      else if (!refused(part) && part.rows.length > 0) {
        setStuck(null);
        store.follow({
          ...trail,
          first: trail.first + trail.ids.length,
          ids: part.rows.map((each) => each.id),
          next: part.continuation,
          total: part.total,
        });
        go(part.rows[0].id);
      } else setStuck("changed");
    } catch {
      setStuck("unread");
    } finally {
      setGoing(false);
    }
  };
  return (
    <>
      <PageHead
        page={of}
        title={title}
        through={[
          { href: LISTS[of].href(), title: LISTS[of].title },
          {
            href: collectionHref(of, id, trail?.from),
            title: (about.state === "live" && about.value.title) || known || LISTS[of].one,
          },
        ]}
        aside={
          trail &&
          place >= 0 && (
            <span className={styles.trail}>
              {count(trail.first + place + 1)} of {count(trail.total)}
              <button
                type="button"
                aria-label="Previous item"
                disabled={place === 0 || !trail.ids[place - 1]}
                onClick={() => go(trail.ids[place - 1])}
              >
                <Way back />
              </button>
              <button
                type="button"
                aria-label="Next item"
                aria-busy={going || undefined}
                disabled={place === trail.ids.length - 1 && !trail.next}
                onClick={() => void on()}
              >
                <Way />
              </button>
            </span>
          )
        }
      />
      {stuck === "unread" && (
        <p className={library.late} role="status">
          The next item can’t be read right now. Try the arrow again.
        </p>
      )}
      {stuck === "changed" && (
        <p className={library.late} role="status">
          These items changed since their table was read, so the next one is not known.{" "}
          <Link href={collectionHref(of, id, trail?.from)}>Open the table again</Link>
        </p>
      )}
      {failed ? (
        <OutOfReach what="This item" again={failed.again} />
      ) : loading ? (
        <>
          <StillLoading />
          <ListPlaceholder look="rows" />
        </>
      ) : !row || !fields ? (
        <p className={library.empty}>This item could not be found in your memory.</p>
      ) : (
        <>
          <dl className={styles.facts}>
            {fields
              .filter((field) => field !== name)
              .map((field) => ({ field, value: valueIn(row, field.name) }))
              .filter(({ value }) => value !== null && value !== undefined && value !== "")
              .map(({ field, value }) => (
                <div key={field.name}>
                  <dt title={field.description ?? undefined}>{fieldWord(field.name)}</dt>
                  <dd>
                    {shared(field, value) ? (
                      <Link
                        href={collectionHref(
                          of,
                          id,
                          writeView({
                            ...FIRST_VIEW,
                            as: of === "plans" ? "table" : null,
                            filters: [{ field: field.name, op: "eq", value }],
                          })
                        )}
                      >
                        {valueWord(value, field)}
                      </Link>
                    ) : (
                      <Value value={value} field={field} timeZone={clock.timeZone} />
                    )}
                  </dd>
                </div>
              ))}
          </dl>
          {row.page && pageHref(row.page) && (
            <p className={styles.aside}>
              <Link href={pageHref(row.page)!}>Open its page in Library</Link>
            </p>
          )}
        </>
      )}
    </>
  );
}

/** A list of parts, such as the lines of an order, as lines of their own. */
function Value({ value, field, timeZone }: { value: unknown; field: Field; timeZone?: string }) {
  const parts = Array.isArray(value) ? value : [value];
  if (!parts.some((part) => typeof part === "object" && part !== null))
    return valueWord(value, field, { timeZone });
  return (
    <ul>
      {parts.map((part, place) => (
        <li key={place}>
          {typeof part === "object" && part !== null
            ? Object.entries(part)
                .filter(([, each]) => each !== null && each !== "")
                .map(([name, each]) => `${fieldWord(name)}: ${valueWord(each)}`)
                .join(", ")
            : valueWord(part)}
        </li>
      ))}
    </ul>
  );
}
