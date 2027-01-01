"use client";

import Link from "next/link";
import { useRef, useState, type ReactNode } from "react";
import type { CollectionList, Refused } from "@/lib/exomem-hosted/cloud-collections";
import type { LibraryCounts, LibraryPages, LibraryTopics } from "@/lib/exomem-hosted/cloud-library";
import { refused } from "./collection-reads";
import { collectionHref, collectionsHref, plansHref } from "./collection-view";
import { count } from "./home-format";
import { HomeLink, PageHead } from "./home-frame";
import { Grey, Line } from "./home-placeholders";
import { useHome } from "./home-provider";
import { KindIcon } from "./library-icon";
import {
  FILE_KINDS,
  kindWord,
  libraryHref,
  noteKindHref,
  NOTE_KINDS,
  pageHref,
  shownTitle,
} from "./library-kinds";
import { type Folders, Find, PageList, StillLoading } from "./library-parts";
import { useLibraryPlace } from "./library-place";
import { useLibraryRead } from "./library-reads";
import type { Read } from "./library-store";
import styles from "./home-library.module.css";

type Counted = Read<LibraryCounts>;
type Chip = {
  key: string;
  icon: string;
  name: string;
  href: string | null;
  number?: number | null;
};

/** Which kind of entity each folder holds. */
export function foldersOf(entities: Counted): Folders {
  if (entities.state !== "live") return new Map();
  return new Map(
    entities.value.entries.flatMap(({ folder, key }) => (folder ? [[folder, key] as const] : []))
  );
}

/** The memory's own count of one kind of page; null when it gives none. */
export function countOf(read: Counted, kind: string): number | null {
  if (read.state !== "live") return null;
  return read.value.entries.find(({ key }) => key === kind)?.count ?? null;
}

const isNote = ({ key, role }: LibraryCounts["entries"][number]) =>
  role === "compiled" && key !== "profile";

/** Every page of a note has one kind, so their sum is the number of notes, when all are there. */
function noteCount(read: Counted): number | null {
  if (read.state !== "live" || !read.value.counted || !read.value.complete) return null;
  const counts = read.value.entries.filter(isNote).map(({ count: some }) => some);
  return counts.reduce<number | null>(
    (sum, some) => (sum === null || some === null ? null : sum + some),
    0
  );
}

function noteChips(read: LibraryCounts): Chip[] {
  const place = (key: string) => (NOTE_KINDS.includes(key) ? NOTE_KINDS.indexOf(key) : 99);
  return read.entries
    .filter((entry) => isNote(entry) && entry.count !== 0)
    .sort((a, b) => place(a.key) - place(b.key))
    .map(({ key, label, count: number }) => ({
      key,
      icon: key,
      name: kindWord(key, true, label),
      href: noteKindHref(key),
      number,
    }));
}

function entityChips(read: LibraryCounts): Chip[] {
  return read.entries
    .filter((entry) => entry.count !== 0)
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
    .map(({ key, label, count: number }) => ({
      key,
      icon: key,
      name: kindWord(key, true, label),
      href: libraryHref("entity", key),
      number,
    }));
}

function RowHead({
  icon,
  title,
  line,
  href,
  number,
}: {
  icon: string;
  title: string;
  line: string;
  href: string;
  number?: number | null;
}) {
  return (
    <Link href={href} className={styles.head}>
      <span className={styles.round} aria-hidden="true">
        <KindIcon kind={icon} />
      </span>
      <span>
        <b>{title}</b>
        <span className={styles.small}>{line}</span>
      </span>
      {number ? <span className={styles.number}>{count(number)}</span> : null}
    </Link>
  );
}

function Chips({ chips, icon, more }: { chips: Chip[]; icon?: string; more?: ReactNode }) {
  return (
    <div className={styles.chips}>
      {chips.map((chip) => {
        const face = (
          <>
            <KindIcon kind={icon ?? chip.icon} other="text" />
            <span>{chip.name}</span>
            {chip.number ? <small>{count(chip.number)}</small> : null}
          </>
        );
        return chip.href ? (
          <Link key={chip.key} href={chip.href}>
            {face}
          </Link>
        ) : (
          <span key={chip.key}>{face}</span>
        );
      })}
      {more}
    </div>
  );
}

function GreyChips() {
  return (
    <Grey className={styles.chips}>
      {[72, 96, 64, 84, 110].map((width, chip) => (
        <span key={chip}>
          <Line width={width} />
        </span>
      ))}
    </Grey>
  );
}

const isRefusal = (value: unknown) => typeof value === "object" && value !== null && refused(value);

/** The chips of one read: grey while it is on its way, a sentence when it fails or holds none. */
function ChipsOf<T>({
  read,
  what,
  chips,
}: {
  read: Read<T> & { again: () => void };
  what: string;
  chips: (value: T) => ReactNode;
}) {
  if (read.state === "loading") return <GreyChips />;
  if (read.state === "failed" || isRefusal(read.value))
    return (
      <p className={styles.note} role="alert">
        {what} can’t be read right now.{" "}
        <button type="button" onClick={read.again}>
          Try again
        </button>
      </p>
    );
  return chips(read.value) || <p className={styles.note}>None yet.</p>;
}

const PROFILES = { view: { of: "type", type: "profile" } };
const COLLECTIONS = { of: "collections" };
const PLANS = { of: "plans" };
const SKILLS = { view: { of: "type", type: "skill" } };

/** Profiles and Skills: the last changed ones by name, and the way to the others. */
function NamedPages({
  type,
  read,
  shown,
}: {
  type: "profile" | "skill";
  read: Read<LibraryPages> & { again: () => void };
  shown: number;
}) {
  return (
    <ChipsOf
      read={read}
      what={kindWord(type, true)}
      chips={({ hits, continuation, partial }) =>
        hits.length === 0 && !partial ? null : (
          <Chips
            icon={type}
            chips={hits.slice(0, shown).map((hit) => ({
              key: hit.ref,
              icon: type,
              name: shownTitle(hit.title).replace(/ profile$/i, ""),
              href: pageHref(hit.ref),
            }))}
            more={
              (hits.length > shown || continuation || partial) && (
                <Link className={styles.more} href={libraryHref(`${type}s`)}>
                  All {type}s
                </Link>
              )
            }
          />
        )
      }
    />
  );
}

function Names({
  read,
  list,
  shown,
}: {
  read: Read<LibraryTopics> & { again: () => void };
  list: "topics" | "projects";
  shown: number;
}) {
  const icon = list === "topics" ? "topic" : "project";
  return (
    <ChipsOf
      read={read}
      what={list === "topics" ? "Topics" : "Projects"}
      chips={(map) => {
        const names = map[list];
        const more = names.length > shown || map.continuation !== null || !map.ready;
        if (names.length === 0 && !more) return null;
        return (
          <Chips
            icon={icon}
            chips={names.slice(0, shown).map(({ key, title }) => ({
              key,
              icon,
              name: title,
              href: libraryHref(icon, key),
            }))}
            more={
              more && (
                <Link className={styles.more} href={libraryHref(list)}>
                  All {list}
                </Link>
              )
            }
          />
        );
      }}
    />
  );
}

/** The collections or the plans by name, each with the memory's own number of its rows. */
function Tracked({
  of,
  read,
  shown,
}: {
  of: "collections" | "plans";
  read: Read<CollectionList | Refused> & { again: () => void };
  shown: number;
}) {
  return (
    <ChipsOf
      read={read}
      what={of === "plans" ? "Your plans" : "Your collections"}
      chips={(value) => {
        if (refused(value)) return null;
        if (value.collections.length === 0)
          return (
            value.partial && (
              <p className={styles.note}>
                Some could not be read, so this may not be all of your {of}.
              </p>
            )
          );
        const all = [...value.collections].sort((a, b) => a.title.localeCompare(b.title, "en"));
        return (
          <Chips
            icon={of === "plans" ? "plan" : "table"}
            chips={all.slice(0, shown).map(({ id, title, count: number }) => ({
              key: id,
              icon: "table",
              name: title,
              href: collectionHref(of, id),
              number,
            }))}
            more={
              (all.length > shown || value.partial) && (
                <Link
                  className={styles.more}
                  href={of === "plans" ? plansHref() : collectionsHref()}
                >
                  All {of}
                </Link>
              )
            }
          />
        );
      }}
    />
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles.group}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

const PARTS = {
  in: [
    { icon: "source", name: "Sources", href: "sources" },
    { icon: "evidence", name: "Evidence", href: "evidence" },
  ],
  up: [
    { icon: "note", name: "Notes", href: null },
    { icon: "entity", name: "Entities", href: "entities" },
  ],
  tracked: [
    { icon: "table", name: "Collections", href: "/collections" },
    { icon: "plan", name: "Plans", href: "/plans" },
  ],
  guides: [
    { icon: "profile", name: "Profiles", href: "profiles" },
    { icon: "skill", name: "Skills", href: "skills" },
  ],
  ties: [
    { icon: "topic", name: "Topics", href: "topics" },
    { icon: "project", name: "Projects", href: "projects" },
    { icon: "relation", name: "Connections", href: null },
  ],
} as const;

function PartBox({
  title,
  parts,
  className,
}: {
  title: string;
  parts: (typeof PARTS)[keyof typeof PARTS];
  className?: string;
}) {
  const { collectionsOffered } = useHome();
  return (
    <section className={className}>
      <h3>{title}</h3>
      <div>
        {parts.map(({ icon, name, href }) => {
          const face = (
            <>
              <span className={styles.round} aria-hidden="true">
                <KindIcon kind={icon} />
              </span>
              <b>{name}</b>
            </>
          );
          const tracked = href === "/collections" || href === "/plans";
          return href && (collectionsOffered || !tracked) ? (
            <Link
              key={name}
              href={
                href === "/collections"
                  ? collectionsHref()
                  : href === "/plans"
                    ? plansHref()
                    : libraryHref(href)
              }
            >
              {face}
            </Link>
          ) : (
            // Its own page is still to come.
            <span key={name}>{face}</span>
          );
        })}
      </div>
    </section>
  );
}

function Join({ apart = false }: { apart?: boolean }) {
  return (
    <svg className={styles.join} width="88" height="364" viewBox="0 0 88 364" aria-hidden="true">
      {apart ? (
        <path d="M4 182H30Q44 182 44 168V100Q44 86 58 86H78M30 182Q44 182 44 196V264Q44 278 58 278H78" />
      ) : (
        <path d="M4 86H30Q44 86 44 100V168Q44 182 58 182M4 278H30Q44 278 44 264V196Q44 182 58 182H78" />
      )}
      <path
        className={styles.tip}
        d={apart ? "M72 80l7 6-7 6M72 272l7 6-7 6" : "M72 176l7 6-7 6"}
      />
      {(apart ? [182] : [86, 278]).map((y) => (
        <circle key={y} cx="4" cy={y} r="3.5" />
      ))}
    </svg>
  );
}

/** The five groups in one picture: what comes in, what it adds up to, and what it guides. */
function Picture() {
  return (
    <div className={styles.picture}>
      <div className={styles.figure}>
        <PartBox title="Comes in" parts={PARTS.in} />
        <Join apart />
        <div className={styles.middle}>
          <PartBox title="Adds up to" parts={PARTS.up} />
          <PartBox title="Tracked" parts={PARTS.tracked} />
        </div>
        <Join />
        <PartBox title="Guides your apps" parts={PARTS.guides} />
      </div>
      <div className={styles.ties} aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      <PartBox title="Ties it together" parts={PARTS.ties} className={styles.base} />
    </div>
  );
}

const PICTURE_KEY = "evermatter-library-picture";

/** Whether the picture is open stays in this browser. */
function usePicture() {
  const [open, setOpen] = useState(() => {
    try {
      return window.localStorage.getItem(PICTURE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const box = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(open);
  const closing = useRef<Animation | null>(null);
  const move = (from: number, to: number, duration: number) => {
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (calm || !box.current?.animate) return null;
    return box.current.animate(
      [
        { height: `${from}px`, opacity: from ? 1 : 0, overflow: "hidden" },
        { height: `${to}px`, opacity: to ? 1 : 0, overflow: "hidden" },
      ],
      { duration, easing: "cubic-bezier(.3, .8, .2, 1)" }
    );
  };
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      window.localStorage.setItem(PICTURE_KEY, next ? "1" : "0");
    } catch {
      /* The picture opens also where the browser keeps nothing. */
    }
    // Opened again while it closes: the end of that no longer takes it away.
    closing.current?.cancel();
    if (next) {
      setShown(true);
      requestAnimationFrame(() => move(0, box.current?.offsetHeight ?? 0, 420));
      return;
    }
    closing.current = move(box.current?.offsetHeight ?? 0, 0, 260);
    if (!closing.current) setShown(false);
    else closing.current.onfinish = () => setShown(false);
  };
  return { open, shown, box, toggle };
}

/** Home's "Library": how the parts of a memory fit together, and the way into each. */
export default function Library() {
  const [asked, setAsked] = useLibraryPlace("asked", "");
  const { collectionsOffered } = useHome();
  const { open, shown, box, toggle } = usePicture();
  const notes = useLibraryRead<LibraryCounts>("counts", { of: "note-types" });
  const entities = useLibraryRead<LibraryCounts>("counts", { of: "entity-types" });
  const map = useLibraryRead<LibraryTopics>("topics", {});
  const profiles = useLibraryRead<LibraryPages>("pages", PROFILES);
  const skills = useLibraryRead<LibraryPages>("pages", SKILLS);
  const collections = useLibraryRead<CollectionList | Refused>(
    "collections/list",
    collectionsOffered ? COLLECTIONS : null
  );
  const plans = useLibraryRead<CollectionList | Refused>(
    "collections/list",
    collectionsOffered ? PLANS : null
  );
  const folders = foldersOf(entities);
  const nothingSaved =
    notes.state === "live" &&
    notes.value.counted &&
    notes.value.complete &&
    notes.value.entries.every(({ count: some }) => some === 0);
  return (
    <>
      <PageHead page="library">
        <button type="button" className={styles.fits} aria-expanded={open} onClick={toggle}>
          {open ? "Hide the picture" : "How it fits together"}
        </button>
      </PageHead>
      <div ref={box}>{shown && <Picture />}</div>
      <Find label="Find anything saved" asked={asked} onFind={setAsked} />
      {asked ? (
        <PageList
          key={asked}
          view={{ of: "everything" }}
          query={asked}
          look="found"
          folders={folders}
          what="Your memory"
        />
      ) : nothingSaved ? (
        <div className={styles.first}>
          <h2>Nothing saved yet</h2>
          <p>What you save through your apps is kept here, sorted by what it is.</p>
          <HomeLink to="apps">See your apps</HomeLink>
        </div>
      ) : (
        <>
          {[
            notes,
            entities,
            ...(collectionsOffered ? [collections, plans] : []),
            map,
            profiles,
            skills,
          ].some(({ state }) => state === "loading") && <StillLoading />}
          <div className={styles.groups}>
            <Group title="Comes in">
              <div className={styles.part}>
                <div className={styles.heads}>
                  <RowHead
                    icon="source"
                    title="Sources"
                    line="what came in"
                    href={libraryHref("sources")}
                  />
                  <RowHead
                    icon="evidence"
                    title="Evidence"
                    line="proof, kept unchanged"
                    href={libraryHref("evidence")}
                  />
                </div>
                <Chips
                  chips={FILE_KINDS.map((kind) => ({
                    key: kind,
                    icon: kind,
                    name: kindWord(kind, true),
                    href: libraryHref(`files/${kind}`),
                  }))}
                />
              </div>
            </Group>
            <Group title="Adds up to">
              <div className={styles.part}>
                <RowHead
                  icon="note"
                  title="Notes"
                  line="what it adds up to"
                  href="#newest"
                  number={noteCount(notes)}
                />
                <ChipsOf
                  read={notes}
                  what="Your notes"
                  chips={(value) => {
                    const chips = noteChips(value);
                    return chips.length > 0 && <Chips chips={chips} />;
                  }}
                />
              </div>
              <div className={styles.part}>
                <RowHead
                  icon="entity"
                  title="Entities"
                  line="people, places, things"
                  href={libraryHref("entities")}
                  number={countOf(notes, "entity")}
                />
                <ChipsOf
                  read={entities}
                  what="Your entities"
                  chips={(value) => {
                    const chips = entityChips(value);
                    return chips.length > 0 && <Chips chips={chips} />;
                  }}
                />
              </div>
            </Group>
            {collectionsOffered && (
              <Group title="Tracked">
                <div className={styles.part}>
                  <RowHead
                    icon="table"
                    title="Collections"
                    line="what you keep a list of"
                    href={collectionsHref()}
                  />
                  <Tracked of="collections" read={collections} shown={9} />
                </div>
                <div className={styles.part}>
                  <RowHead icon="plan" title="Plans" line="what comes next" href={plansHref()} />
                  <Tracked of="plans" read={plans} shown={6} />
                </div>
              </Group>
            )}
            <Group title="Guides your apps">
              <div className={styles.part}>
                <RowHead
                  icon="profile"
                  title="Profiles"
                  line="what you prefer"
                  href={libraryHref("profiles")}
                  number={countOf(notes, "profile")}
                />
                <NamedPages type="profile" read={profiles} shown={9} />
              </div>
              <div className={styles.part}>
                <RowHead
                  icon="skill"
                  title="Skills"
                  line="how things are done"
                  href={libraryHref("skills")}
                  number={countOf(notes, "skill")}
                />
                <NamedPages type="skill" read={skills} shown={4} />
              </div>
            </Group>
            <Group title="Ties it together">
              <div className={styles.part}>
                <RowHead
                  icon="topic"
                  title="Topics"
                  line="what it is about"
                  href={libraryHref("topics")}
                />
                <Names read={map} list="topics" shown={9} />
              </div>
              <div className={styles.part}>
                <RowHead
                  icon="project"
                  title="Projects"
                  line="what it is for"
                  href={libraryHref("projects")}
                />
                <Names read={map} list="projects" shown={8} />
              </div>
            </Group>
          </div>
          <section id="newest" className={styles.newest}>
            <h2>Newest</h2>
            <PageList
              view={{ of: "newest" }}
              look="days"
              folders={folders}
              what="Your newest pages"
              empty="Nothing here yet."
            />
          </section>
        </>
      )}
    </>
  );
}
