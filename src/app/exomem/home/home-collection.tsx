"use client";

import { useState } from "react";
import type { CollectionFields, CollectionList } from "@/lib/exomem-hosted/cloud-collections";
import { SegmentedSwitch } from "@/components/exomem/SegmentedSwitch";
import { Chart } from "./collection-chart";
import type { RowsPage } from "./collection-reads";
import { type Show, useCollectionRead, useCollectionView } from "./collection-state";
import { RowsTable, rowsBody, TablePlaceholder } from "./collection-table";
import { Chosen, DaysTool, ExportTool, FilterTool } from "./collection-tools";
import {
  asFilters,
  collectionsHref,
  type CollectionView,
  type Field,
  fieldWord,
  LONGEST,
  nameOf,
  orderOf,
  plansHref,
} from "./collection-view";
import { itemsWord } from "./collection-words";
import { PageHead } from "./home-frame";
import { useHome } from "./home-provider";
import { Find, OutOfReach, StillLoading } from "./library-parts";
import { keyOf } from "./library-store";
import library from "./home-library.module.css";
import styles from "./home-collections.module.css";

export const LISTS = {
  collections: { title: "Collections", one: "Collection", href: collectionsHref },
  plans: { title: "Plans", one: "Plan", href: plansHref },
} as const;

/** The name that the list already knows, so that it stands there before the first answer. */
export function useKnownTitle(of: "collections" | "plans", id: string): string | null {
  const { library: store } = useHome();
  const list = store.get(keyOf("collections/list", { of }));
  if (list?.state !== "live") return null;
  return (
    (list.value as Partial<CollectionList>).collections?.find((each) => each.id === id)?.title ??
    null
  );
}

/** The reader's own day, for what is late and what is next. */
export function useToday(): string {
  const { clock } = useHome();
  return new Intl.DateTimeFormat("sv-SE", { timeZone: clock.timeZone }).format(clock.now);
}

/** Find, in the one column that names an item. */
export function NameFind({
  field,
  view,
  show,
}: {
  field: Field | null;
  view: CollectionView;
  show: Show;
}) {
  if (!field || (field.type !== "string" && field.type !== "link"))
    return <span className={styles.gap} />;
  const ours = (filter: CollectionView["filters"][number]) =>
    filter.field === field.name && filter.op === "icontains";
  const held = view.filters.find(ours);
  const asked = held && "value" in held ? String(held.value) : "";
  return (
    <Find
      label={`Find by ${fieldWord(field.name).toLowerCase()}`}
      asked={asked}
      paused
      onFind={(phrase) =>
        show(
          {
            filters: [
              ...view.filters.filter((filter) => !ours(filter)),
              ...(phrase
                ? [{ field: field.name, op: "icontains" as const, value: phrase.slice(0, LONGEST) }]
                : []),
            ],
          },
          Boolean(asked && phrase)
        )
      }
    />
  );
}

/** One collection: its rows as a table, or its numbers as a chart over them. */
export default function OneCollection({ id }: { id: string }) {
  const { view: asked, show } = useCollectionView();
  const [tooLong, setTooLong] = useState<string | null>(null);
  // Nobody asked for the first order, so a collection too large for it opens without one.
  const view = tooLong === id && asked.sort === undefined ? { ...asked, sort: null } : asked;
  const about = useCollectionRead<CollectionFields>("collections/fields", { id });
  const rows = useCollectionRead<RowsPage>(
    "collections/page",
    about.state === "live" ? rowsBody("collections", id, view, about.value) : null
  );
  if (
    rows.state === "refused" &&
    rows.why === "too_long" &&
    view.sort === undefined &&
    tooLong !== id
  )
    setTooLong(id);
  const total = rows.state === "live" ? rows.value.total : null;
  const known = useKnownTitle("collections", id);
  const today = useToday();
  const title = about.state === "live" ? about.value.title : (known ?? "Collection");
  const as = view.as === "chart" ? "chart" : "table";
  return (
    <>
      <PageHead
        page="collections"
        title={title}
        through={[{ href: collectionsHref(), title: "Collections" }]}
        aside={total === null ? "" : itemsWord(total)}
      >
        <span className={styles.room} />
      </PageHead>
      {about.state === "loading" && (
        <>
          <div className={library.find} aria-hidden="true" />
          <StillLoading />
          <TablePlaceholder />
        </>
      )}
      {about.state === "refused" && about.why === "absent" ? (
        <p className={library.empty}>This collection could not be found in your memory.</p>
      ) : (
        (about.state === "failed" || about.state === "refused") && (
          <OutOfReach what="This collection" again={about.again} />
        )
      )}
      {about.state === "live" && (
        <>
          <div className={styles.tools}>
            <NameFind field={nameOf(about.value)} view={view} show={show} />
            <FilterTool id={id} fields={about.value.fields} view={view} show={show} />
            <ExportTool
              // A file holds the items of one question, and a new one ends it.
              key={JSON.stringify(view.filters.concat(view.days ? asFilters(view.days) : []))}
              of="collections"
              id={id}
              title={title}
              fields={about.value.fields}
              view={view}
              order={orderOf(about.value, "collections", view)}
              total={total}
              failed={rows.state === "failed" || rows.state === "refused"}
            />
            <div className={styles.switch}>
              <SegmentedSwitch
                size="row"
                label="Show as"
                value={as}
                onChange={(next) => show({ as: next === "table" ? null : next })}
                options={[
                  { value: "table", label: "Table" },
                  { value: "chart", label: "Chart" },
                ]}
              />
            </div>
          </div>
          <Chosen fields={about.value.fields} view={view} show={show} />
          <DaysTool id={id} fields={about.value.fields} view={view} show={show} today={today} />
          {as === "chart" && <Chart id={id} about={about.value} view={view} show={show} />}
          <RowsTable
            of="collections"
            id={id}
            about={about.value}
            view={view}
            show={show}
            heading={as === "chart" ? "All of them" : undefined}
          />
        </>
      )}
    </>
  );
}
