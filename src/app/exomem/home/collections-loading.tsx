"use client";

import { useSelectedLayoutSegments } from "next/navigation";
import { TablePlaceholder } from "./collection-table";
import { LISTS } from "./home-collection";
import { CardsPlaceholder } from "./home-collections";
import { PageHead } from "./home-frame";
import { PlansPlaceholder } from "./home-plans";
import { ListPlaceholder } from "./library-parts";
import styles from "./home-library.module.css";

/** What stands on these pages until Home knows whose it is: the way here, and the page's shape. */
export function CollectionsLoading({ of }: { of: "collections" | "plans" }) {
  const [, id, row] = (useSelectedLayoutSegments() ?? []).flatMap((part) => part.split("/"));
  const list = LISTS[of];
  if (!id)
    return (
      <>
        <PageHead page={of} />
        {of === "plans" ? <PlansPlaceholder first /> : <CardsPlaceholder first />}
      </>
    );
  return (
    <>
      <PageHead
        page={of}
        title={row ? "Item" : list.one}
        through={[{ href: list.href(), title: list.title }]}
      />
      {!row && <div className={styles.find} aria-hidden="true" />}
      {row || of === "plans" ? <ListPlaceholder first look="rows" /> : <TablePlaceholder first />}
    </>
  );
}
