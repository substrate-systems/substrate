"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { CollectionFields, CollectionList } from "@/lib/exomem-hosted/cloud-collections";
import { SmallChart } from "./collection-chart";
import { useCollectionRead } from "./collection-state";
import { collectionHref } from "./collection-view";
import { itemsWord } from "./collection-words";
import { HomeLink, PageHead } from "./home-frame";
import { Grey, Line } from "./home-placeholders";
import { OutOfReach, StillLoading } from "./library-parts";
import library from "./home-library.module.css";
import styles from "./home-collections.module.css";

type Listed = CollectionList["collections"][number];

/** The collections of each folder; those without one come first, under no name. */
export function byFolder(all: readonly Listed[]): [string, Listed[]][] {
  const folders = new Map<string, Listed[]>();
  for (const each of [...all].sort((a, b) => a.title.localeCompare(b.title, "en")))
    folders.set(each.folder ?? "", [...(folders.get(each.folder ?? "") ?? []), each]);
  return [...folders].sort(([a], [b]) => a.localeCompare(b, "en"));
}

/** True from the first moment that the element is on screen, so that a long list reads little. */
export function useSeen<T extends HTMLElement>() {
  const box = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const element = box.current;
    if (!element || seen) return;
    const watch = new IntersectionObserver(([entry]) => entry.isIntersecting && setSeen(true), {
      rootMargin: "80px",
    });
    watch.observe(element);
    return () => watch.disconnect();
  }, [seen]);
  return { box, seen };
}

function Card({ id, title, count: number }: Listed) {
  const { box, seen } = useSeen<HTMLLIElement>();
  const about = useCollectionRead<CollectionFields>(
    "collections/fields",
    seen && number !== 0 ? { id } : null,
    { refresh: false }
  );
  return (
    <li ref={box}>
      <Link href={collectionHref("collections", id)} className={styles.card}>
        <b>{title}</b>
        <span>{number === null ? "" : itemsWord(number)}</span>
        <span className={styles.small} aria-hidden="true">
          {about.state === "live" && <SmallChart id={id} about={about.value} />}
        </span>
      </Link>
    </li>
  );
}

export function CardsPlaceholder({ first }: { first?: boolean }) {
  return (
    <Grey first={first} className={styles.cards}>
      {[110, 90, 130, 100, 120, 80].map((width, card) => (
        <span key={card} className={styles.card}>
          <b>
            <Line width={width} />
          </b>
          <span>
            <Line width={70} />
          </span>
          <span className={styles.small} />
        </span>
      ))}
    </Grey>
  );
}

/** What a list says when it is empty, when it is out of reach, or when a part is missing. */
export function ListState({
  what,
  read,
  none,
}: {
  what: string;
  read: ReturnType<typeof useCollectionRead<CollectionList>>;
  none: string;
}) {
  if (read.state === "loading") return null;
  if (read.state !== "live") return <OutOfReach what={what} again={read.again} />;
  const { collections, partial } = read.value;
  if (partial)
    return <p className={library.late}>Some could not be read, so this list may be incomplete.</p>;
  return collections.length > 0 ? null : (
    <div className={library.first}>
      <h2>Nothing here yet</h2>
      <p>{none}</p>
      <HomeLink to="apps">See your apps</HomeLink>
    </div>
  );
}

/** Home's "Collections": every table that the memory keeps, by its folder. */
export default function Collections() {
  const read = useCollectionRead<CollectionList>("collections/list", { of: "collections" });
  return (
    <>
      <PageHead page="collections" />
      <ListState
        what="Your collections"
        read={read}
        none="Ask your assistant to keep a list for you, such as what you own, read or watch."
      />
      {read.state === "loading" && (
        <>
          <StillLoading />
          <CardsPlaceholder />
        </>
      )}
      {read.state === "live" &&
        byFolder(read.value.collections).map(([folder, all]) => (
          <section key={folder} className={styles.folder}>
            {folder && <h2>{folder}</h2>}
            <ul className={styles.cards}>
              {all.map((each) => (
                <Card key={each.id} {...each} />
              ))}
            </ul>
          </section>
        ))}
    </>
  );
}
