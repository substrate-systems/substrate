"use client";

import { useSelectedLayoutSegments } from "next/navigation";
import { PageHead } from "./home-frame";
import { Grey, Line } from "./home-placeholders";
import { useHome } from "./home-provider";
import { kindAt, libraryHref, nameListTitle } from "./library-kinds";
import { ListPlaceholder } from "./library-parts";
import { useLibraryName } from "./library-name";
import styles from "./home-library.module.css";

/** The groups of Library: how many rows each has is known before anything is read. */
function GroupsPlaceholder() {
  const { collectionsOffered } = useHome();
  return (
    <Grey first className={styles.groups}>
      {[1, 2, 2, 2, ...(collectionsOffered ? [2] : [])].map((rows, group) => (
        <div key={group} className={styles.group}>
          <h2>
            <Line width={90} />
          </h2>
          {[...Array(rows).keys()].map((row) => (
            <div key={row} className={styles.part}>
              <div className={styles.head}>
                <span className={styles.round} />
                <span>
                  <b>
                    <Line width={110} />
                  </b>
                  <span className={styles.small}>
                    <Line width={130} />
                  </span>
                </span>
              </div>
              <div className={styles.chips}>
                {[72, 96, 64, 84, 110].map((width, chip) => (
                  <span key={chip}>
                    <Line width={width} />
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      ))}
    </Grey>
  );
}

/** What stands on a page of Library until Home knows whose it is: its title, and its shape. */
export function LibraryLoading() {
  const segments = (useSelectedLayoutSegments() ?? []).flatMap((part) => part.split("/"));
  const name = useLibraryName();
  const library = { href: libraryHref(), title: "Library" };
  if (segments[0] === "page")
    return (
      <>
        <PageHead page="library" title="Page" through={[library]} />
        <ListPlaceholder first look="rows" />
      </>
    );
  const kind = segments.length > 1 ? kindAt(segments.slice(1), name ?? "") : null;
  if (kind === null)
    return (
      <>
        <PageHead page="library" />
        <div className={styles.find} aria-hidden="true" />
        <GroupsPlaceholder />
      </>
    );
  const names = typeof kind === "string";
  return (
    <>
      <PageHead
        page="library"
        title={names ? nameListTitle(kind) : kind.title}
        through={[
          library,
          ...(!names && kind.within
            ? [{ href: libraryHref(kind.within.address), title: kind.within.title }]
            : []),
        ]}
      />
      <div className={styles.find} aria-hidden="true" />
      <ListPlaceholder first look={names ? "rows" : kind.look} />
    </>
  );
}
