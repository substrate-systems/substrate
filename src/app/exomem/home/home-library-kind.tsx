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
import { useHome } from "./home-provider";
import { useLibraryName } from "./library-name";
import { useLibraryPlace } from "./library-place";
import { useLibraryRead } from "./library-reads";
import styles from "./home-library.module.css";

const LIBRARY = { href: libraryHref(), title: "Library" };

/** "All" and the parts of a kind, as links, so that each has its address. */
function Tabs({
  all,
  current,
  parts,
}: {
  all: string;
  /** The part that the page shows, or none for all of them. */
  current?: string;
  parts: { key: string; href: string; name: string; number?: number | null }[];
}) {
  return (
    <nav className={styles.tabs} aria-label="Kinds">
      {[{ key: "", href: all, name: "All", number: null }, ...parts].map(
        ({ key, href, name, number }) => {
          const words = (
            <>
              {name}
              {number ? <small>{count(number)}</small> : null}
            </>
          );
          const here = (current ?? "") === key ? "page" : undefined;
          // From one name to the next on the same page is the browser's own step.
          return current && href.includes("#") ? (
            <a key={key} href={href.slice(href.indexOf("#"))} aria-current={here}>
              {words}
            </a>
          ) : (
            <Link key={key} href={href} aria-current={here}>
              {words}
            </Link>
          );
        }
      )}
    </nav>
  );
}

function OneKind({ address, kind }: { address: readonly string[]; kind: Kind }) {
  const [group, part] = address;
  const { view } = kind;
  /** What the memory calls this view by. */
  const key =
    view.of === "type"
      ? view.type
      : view.of === "entities"
        ? view.kind
        : "key" in view
          ? view.key
          : null;
  const [asked, setAsked] = useLibraryPlace(`asked ${JSON.stringify(view)}`, "");
  const notes = useLibraryRead<LibraryCounts>("counts", { of: "note-types" });
  const entities = useLibraryRead<LibraryCounts>("counts", { of: "entity-types" });
  const map = useLibraryRead<LibraryTopics>(
    "topics",
    kind.view.of === "topic" || kind.view.of === "project" ? {} : null
  );
  const total =
    view.of === "type"
      ? countOf(notes, view.type)
      : view.of === "entities"
        ? view.kind
          ? countOf(entities, view.kind)
          : countOf(notes, "entity")
        : null;
  const oneKind = view.of === "entities" && view.kind !== undefined;
  const folders = foldersOf(entities);
  // The name that the memory gives, over the one that the address spells.
  const names =
    map.state === "live" && (view.of === "topic" || view.of === "project")
      ? map.value[view.of === "topic" ? "topics" : "projects"]
      : [];
  const topic = names.find((entry) => entry.key === key)?.title;
  const counted = (view.of === "type" || view.of === "entities" ? [notes, entities] : [])
    .flatMap((read) => (read.state === "live" ? read.value.entries : []))
    .find((entry) => entry.key === key);
  const title =
    topic ??
    (key && counted && !["profile", "skill"].includes(key)
      ? kindWord(key, true, counted.label)
      : kind.title);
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
      {/* The memory gives a topic as a whole, without what came in, and does not search inside it. */}
      {view.of === "topic" ? (
        <p className={styles.empty}>
          What your apps wrote on this topic. Sources and files are not listed here.
        </p>
      ) : (
        <Find label={`Find in ${title}`} asked={asked} onFind={setAsked} />
      )}
      {view.of === "entities" && entities.state === "live" && (
        <Tabs
          all={libraryHref("entities")}
          current={view.kind}
          parts={entities.value.entries
            .filter((entry) => entry.count !== 0)
            .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
            .map(({ key: part, label, count: number }) => ({
              key: part,
              href: libraryHref("entity", part),
              name: kindWord(part, true, label),
              number,
            }))}
        />
      )}
      {view.of === "entities" && entities.state !== "live" && <div className={styles.tabs} />}
      {kind.look === "tiles" && (
        <Tabs
          all={libraryHref(group)}
          current={part}
          parts={FILE_KINDS.map((file) => ({
            key: file,
            href: libraryHref(`${group}/${file}`),
            name: kindWord(file, true),
          }))}
        />
      )}
      {/* Only the memory's list of kinds says which folder holds this one. */}
      {oneKind && entities.state === "loading" ? (
        <>
          <StillLoading />
          <ListPlaceholder look={kind.look} />
        </>
      ) : oneKind && entities.state === "failed" ? (
        <OutOfReach what={title} again={entities.again} />
      ) : (
        <PageList
          key={asked}
          view={view}
          query={asked}
          look={kind.look}
          folders={folders}
          total={total}
          keep={
            oneKind ? ({ folder }) => folder !== null && folders.get(folder) === key : undefined
          }
          what={title}
          empty={
            view.of === "topic"
              ? "Nothing that your apps wrote is under this topic yet."
              : undefined
          }
        />
      )}
    </>
  );
}

/** Every topic or project by its name. Their names are few and here already, so typing filters. */
function NameListPage({ list }: { list: NameList }) {
  const [typed, setTyped] = useState("");
  const [marks, setMarks] = useState<string[]>([]);
  const { library } = useHome();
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
            onRestart={() => {
              setMarks([]);
              library.load("topics", {}, true);
            }}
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
  onRestart,
}: {
  list: NameList;
  mark?: string;
  typed: string;
  /** Only the last part has the way to the next one. */
  onMore?: (mark: string) => void;
  /** A mark goes out of date, so after a second failure the list begins again. */
  onRestart: () => void;
}) {
  const read = useLibraryRead<LibraryTopics>("topics", mark ? { continuation: mark } : {}, {
    refresh: false,
  });
  const [tried, setTried] = useState(false);
  const again = () => {
    if (mark && tried) return onRestart();
    setTried(true);
    read.again();
  };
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
        <OutOfReach what={nameListTitle(list)} again={again} />
      </li>
    );
  const names = read.value[list].filter(({ title }) => title.toLowerCase().includes(typed));
  const next = read.value.continuation;
  return (
    <>
      {names.map(({ key, title, description }) => (
        <li key={key}>
          <Link
            href={libraryHref(list === "topics" ? "topic" : "project", key)}
            className={`${styles.row} ${styles.signed}`}
          >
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

/** One kind of page, or every topic or project. The server checked the address, not the name. */
export default function LibraryKind({ address }: { address: readonly string[] }) {
  const name = useLibraryName();
  if (name === null) return null;
  const kind = kindAt(address, name);
  if (kind === null)
    return (
      <>
        <PageHead page="library" title="Library" through={[LIBRARY]} />
        <p className={styles.empty}>This address names nothing in your Library.</p>
      </>
    );
  return typeof kind === "string" ? (
    <NameListPage list={kind} />
  ) : (
    <OneKind key={`${address.join("/")}#${name}`} address={address} kind={kind} />
  );
}
