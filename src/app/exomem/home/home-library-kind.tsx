"use client";

import Link from "next/link";
import { useState } from "react";
import type { LibraryCounts, LibraryTopics } from "@/lib/exomem-hosted/cloud-library";
import { count } from "./home-format";
import { PageHead } from "./home-frame";
import { countOf, foldersOf } from "./home-library";
import { KindIcon } from "./library-icon";
import {
  FILE_KINDS,
  kindAt,
  kindWord,
  libraryHref,
  type Kind,
  type NameList,
  nameListTitle,
} from "./library-kinds";
import { Find, ListPlaceholder, OutOfReach, PageList, StillLoading } from "./library-parts";
import { useLibraryRead } from "./library-reads";
import styles from "./home-library.module.css";

const LIBRARY = { href: libraryHref(), title: "Library" };

/** "All" and the parts of a kind, as links, so that each has its address. */
function Tabs({
  group,
  part,
  parts,
}: {
  group: string;
  part?: string;
  parts: { key: string; name: string; number?: number | null }[];
}) {
  return (
    <nav className={styles.tabs} aria-label="Kinds">
      {[{ key: "", name: "All", number: null }, ...parts].map(({ key, name, number }) => (
        <Link
          key={key}
          href={libraryHref(key ? `${group}/${key}` : group)}
          aria-current={(part ?? "") === key ? "page" : undefined}
        >
          {name}
          {number ? <small>{count(number)}</small> : null}
        </Link>
      ))}
    </nav>
  );
}

function OneKind({ address, kind }: { address: readonly string[]; kind: Kind }) {
  const [group, part] = address;
  const [asked, setAsked] = useState("");
  const notes = useLibraryRead<LibraryCounts>("counts", { of: "note-types" });
  const entities = useLibraryRead<LibraryCounts>("counts", { of: "entity-types" });
  const map = useLibraryRead<LibraryTopics>(
    "topics",
    kind.view.of === "topic" || kind.view.of === "project" ? {} : null
  );
  const { view } = kind;
  const total =
    view.of === "type"
      ? countOf(notes, view.type)
      : view.of === "entities"
        ? view.kind
          ? countOf(entities, view.kind)
          : countOf(notes, "entity")
        : null;
  // A name that the memory gives, over the one that the address spells.
  const named =
    map.state === "live" && (group === "topics" || group === "projects")
      ? map.value[group].find(({ key }) => key === part)?.title
      : [notes, entities].flatMap((read) =>
          read.state === "live"
            ? read.value.entries.filter(({ key }) => key === (part ?? group))
            : []
        )[0]?.label;
  const title =
    view.of === "topic" || view.of === "project"
      ? (named ?? kind.title)
      : view.of === "type" || (view.of === "entities" && view.kind)
        ? view.of === "type" && ["profile", "skill"].includes(view.type)
          ? kind.title
          : kindWord(part ?? group, true, named)
        : kind.title;
  return (
    <>
      <PageHead
        page="library"
        title={title}
        through={[
          LIBRARY,
          ...(kind.within
            ? [{ href: libraryHref(kind.within.address), title: kind.within.title }]
            : []),
        ]}
      >
        {total ? <span className={styles.total}>{count(total)}</span> : null}
      </PageHead>
      <Find label={`Find in ${title}`} onFind={setAsked} />
      {view.of === "entities" && entities.state === "live" && (
        <Tabs
          group="entities"
          part={part}
          parts={entities.value.entries
            .filter((entry) => entry.count !== 0)
            .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
            .map(({ key, label, count: number }) => ({
              key,
              name: kindWord(key, true, label),
              number,
            }))}
        />
      )}
      {view.of === "entities" && entities.state !== "live" && <div className={styles.tabs} />}
      {kind.look === "tiles" && (
        <Tabs
          group={group}
          part={part}
          parts={FILE_KINDS.map((key) => ({ key, name: kindWord(key, true) }))}
        />
      )}
      <PageList
        key={asked}
        view={view}
        query={asked}
        look={kind.look}
        folders={foldersOf(entities)}
        total={total}
        what={title}
      />
    </>
  );
}

/** Every topic or project by its name. Their names are few and here already, so typing filters. */
function NameListPage({ list }: { list: NameList }) {
  const [typed, setTyped] = useState("");
  const [marks, setMarks] = useState<string[]>([]);
  const title = nameListTitle(list);
  return (
    <>
      <PageHead page="library" title={title} through={[LIBRARY]} />
      <Find label={`Find in ${title}`} onFind={setTyped} onType={setTyped} />
      <ul className={styles.names}>
        {[undefined, ...marks].map((mark, index) => (
          <NamePart
            key={mark ?? ""}
            list={list}
            mark={mark}
            typed={typed.toLowerCase()}
            onMore={
              index === marks.length ? (next) => setMarks((held) => [...held, next]) : undefined
            }
          />
        ))}
      </ul>
    </>
  );
}

function NamePart({
  list,
  mark,
  typed,
  onMore,
}: {
  list: NameList;
  mark?: string;
  typed: string;
  /** Only the last part has the way to the next one. */
  onMore?: (mark: string) => void;
}) {
  const read = useLibraryRead<LibraryTopics>("topics", mark ? { continuation: mark } : {}, {
    refresh: false,
  });
  if (read.state === "loading")
    return (
      <li>
        <StillLoading />
        <ListPlaceholder look="rows" />
      </li>
    );
  if (read.state === "failed")
    return (
      <li>
        <OutOfReach what={nameListTitle(list)} again={read.again} />
      </li>
    );
  const names = read.value[list].filter(({ title }) => title.toLowerCase().includes(typed));
  const next = read.value.continuation;
  return (
    <>
      {names.map(({ key, title, description }) => (
        <li key={key}>
          <Link href={libraryHref(`${list}/${key}`)} className={`${styles.row} ${styles.signed}`}>
            <KindIcon kind={list === "topics" ? "topic" : "project"} />
            <span className={styles.rowText}>
              {title}
              {description && <em>{description}</em>}
            </span>
          </Link>
        </li>
      ))}
      {!read.value.ready && (
        <li className={styles.empty}>Your memory is still sorting this. Look again in a minute.</li>
      )}
      {read.value.ready && !next && !mark && names.length === 0 && (
        <li className={styles.empty}>{typed ? "Nothing found." : "None yet."}</li>
      )}
      {onMore && next && (
        <li>
          <button type="button" className={styles.more} onClick={() => onMore(next)}>
            Look for more
          </button>
        </li>
      )}
    </>
  );
}

/** One kind of page, or every topic or project. The address was checked on the server. */
export default function LibraryKind({ address }: { address: readonly string[] }) {
  const kind = kindAt(address);
  if (kind === null) return null;
  return typeof kind === "string" ? (
    <NameListPage list={kind} />
  ) : (
    <OneKind key={address.join("/")} address={address} kind={kind} />
  );
}
