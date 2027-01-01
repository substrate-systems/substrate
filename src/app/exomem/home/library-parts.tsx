"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/exomem/Button";
import type { LibraryPages, LibraryView } from "@/lib/exomem-hosted/cloud-library";
import { type Clock, count } from "./home-format";
import { Grey, Line } from "./home-placeholders";
import { useHome } from "./home-provider";
import { KindIcon } from "./library-icon";
import {
  changedOn,
  kindWord,
  pageHref,
  plainExcerpt,
  shownTitle,
  type Kind,
} from "./library-kinds";
import { useLibraryRead, useLost } from "./library-reads";
import { useLibraryPlace } from "./library-place";
import { FIRST_STEP, pageFrom, type Step, type Turned } from "./library-steps";
import { keyOf } from "./library-store";
import styles from "./home-library.module.css";

type Hit = LibraryPages["hits"][number];

/** Said once a read has taken a second, so that a quick one says nothing. */
export function StillLoading({ children = "Still loading…" }: { children?: string }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(true), 1000);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <p className={styles.late} role="status">
      {late && children}
    </p>
  );
}

export function OutOfReach({ what, again }: { what: string; again: () => void }) {
  return (
    <div className={styles.failed} role="alert">
      <p>{what} can’t be read right now.</p>
      <Button size="row" onClick={again}>
        Try again
      </Button>
    </div>
  );
}

/**
 * Asks only when the person submits: a new phrase takes the memory a second or more. The rows of one
 * collection are found sooner, so there a pause in the typing asks too.
 */
export function Find({
  label,
  asked = "",
  onFind,
  onType,
  paused = false,
}: {
  label: string;
  /** What was asked before, on the way back. */
  asked?: string;
  onFind: (phrase: string) => void;
  /** For a list that is here already, which typing filters without a read. */
  onType?: (typed: string) => void;
  /** A pause in the typing finds too. */
  paused?: boolean;
}) {
  const lost = useLost();
  const field = useRef<HTMLInputElement>(null);
  const found = useRef(asked);
  const pause = useRef<ReturnType<typeof setTimeout>>(undefined);
  // A pause can end after the page around the field has changed.
  const latest = useRef(onFind);
  useEffect(() => {
    latest.current = onFind;
  });
  const find = (phrase: string) => {
    clearTimeout(pause.current);
    if (phrase === found.current) return;
    found.current = phrase;
    latest.current(phrase);
  };
  useEffect(() => {
    // Back, or a filter taken away, changes what was asked without this field.
    if (found.current === asked) return;
    clearTimeout(pause.current);
    found.current = asked;
    if (field.current) field.current.value = asked;
  }, [asked]);
  useEffect(() => () => clearTimeout(pause.current), [lost]);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    find(field.current!.value.trim());
  };
  return (
    // What was typed goes with the session: a new form has an empty field.
    <form key={lost ? "over" : "open"} className={styles.find} role="search" onSubmit={submit}>
      <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="8.8" cy="8.8" r="5.3" />
        <path d="M12.8 12.8l4 4" />
      </svg>
      {/* No name: the phrase never becomes part of an address. */}
      <input
        ref={field}
        type="search"
        placeholder={label}
        aria-label={label}
        defaultValue={lost ? "" : asked}
        autoComplete="off"
        maxLength={2048}
        enterKeyHint="search"
        onChange={({ target }) => {
          const typed = target.value.trim();
          clearTimeout(pause.current);
          if (onType) onType(typed);
          else if (target.value === "") find("");
          else if (paused && typed.length > 1) pause.current = setTimeout(find, 700, typed);
        }}
      />
    </form>
  );
}

/** A page's own link, or its plain name where the memory gives no address for it. */
function PageLink({
  hit,
  className,
  children,
}: {
  hit: Hit;
  className: string;
  children: ReactNode;
}) {
  const href = pageHref(hit.ref);
  return href ? (
    <Link href={href} className={className}>
      {children}
    </Link>
  ) : (
    <span className={className}>{children}</span>
  );
}

function initials(name: string): string {
  return name
    .replace(/\(.*/, "")
    .split(/\s+/)
    .filter((word) => /^\p{L}/u.test(word))
    .slice(0, 2)
    .map((word) => word[0].toUpperCase())
    .join("");
}

/** What a page is, as far as its entry in a list says. */
function kindOfHit(hit: Hit, folders: Folders): string {
  if (hit.type === "entity") return (hit.folder && folders.get(hit.folder)) || "entity";
  if (hit.type === "source") return hit.media ?? "source";
  return hit.type ?? "text";
}

/** Which kind of entity each folder holds, from the memory's own list of kinds. */
export type Folders = ReadonlyMap<string, string>;

type EntryProps = { hit: Hit; folders: Folders };

function RowEntry({ hit, folders, aside }: EntryProps & { aside: "kind" | "day" | "both" }) {
  const { clock } = useHome();
  const kind = kindOfHit(hit, folders);
  const day = changedOn(hit.updated, clock);
  const excerpt = aside === "day" ? plainExcerpt(hit.excerpt, hit.title) : null;
  const signed = aside !== "day";
  return (
    <PageLink hit={hit} className={`${styles.row} ${signed ? styles.signed : ""}`}>
      {signed && <KindIcon kind={kind} />}
      <span className={styles.rowText}>
        {shownTitle(hit.title)}
        {excerpt && <em>{excerpt}</em>}
      </span>
      <span className={styles.small}>
        {[aside !== "day" && kindWord(kind), aside !== "kind" && day].filter(Boolean).join(", ")}
      </span>
    </PageLink>
  );
}

function CardEntry({ hit, folders }: EntryProps) {
  const kind = kindOfHit(hit, folders);
  const title = shownTitle(hit.title);
  return (
    <PageLink hit={hit} className={styles.card}>
      <span className={styles.disc} aria-hidden="true">
        {(kind === "person" && initials(title)) || <KindIcon kind={kind} other="entity" />}
      </span>
      <span>
        <b>{title}</b>
        <span className={styles.small}>{kindWord(kind)}</span>
      </span>
    </PageLink>
  );
}

/** A file as a small sheet with its first words, or with its sign when it has none. */
function TileEntry({ hit, folders }: EntryProps) {
  const { clock } = useHome();
  const kind = kindOfHit(hit, folders);
  const words = ["image", "audio", "video"].includes(kind)
    ? null
    : plainExcerpt(hit.excerpt, hit.title);
  return (
    <PageLink hit={hit} className={styles.tile}>
      <span className={styles.preview} aria-hidden="true">
        {words ? <span className={styles.sheet}>{words}</span> : <KindIcon kind={kind} />}
      </span>
      <b>{shownTitle(hit.title)}</b>
      <span className={styles.small}>
        {[kindWord(kind), changedOn(hit.updated, clock)].filter(Boolean).join(", ")}
      </span>
    </PageLink>
  );
}

function PanelEntry({ hit }: EntryProps) {
  const excerpt = plainExcerpt(hit.excerpt, hit.title);
  return (
    <PageLink hit={hit} className={styles.panel}>
      <KindIcon kind={hit.type ?? "skill"} />
      <b>{shownTitle(hit.title).replace(/ profile$/i, "")}</b>
      {excerpt && <span>{excerpt}</span>}
    </PageLink>
  );
}

type Look = Kind["look"] | "days" | "found";

function Entries({ hits, look, folders }: { hits: Hit[]; look: Look; folders: Folders }) {
  const { clock } = useHome();
  if (look !== "days") {
    const list = {
      rows: styles.rows,
      found: styles.rows,
      cards: styles.cards,
      tiles: styles.tiles,
      panels: styles.panels,
    }[look];
    return (
      <ul className={list}>
        {hits.map((hit) => (
          <li key={hit.ref}>
            {look === "cards" ? (
              <CardEntry hit={hit} folders={folders} />
            ) : look === "tiles" ? (
              <TileEntry hit={hit} folders={folders} />
            ) : look === "panels" ? (
              <PanelEntry hit={hit} folders={folders} />
            ) : (
              <RowEntry hit={hit} folders={folders} aside={look === "found" ? "both" : "day"} />
            )}
          </li>
        ))}
      </ul>
    );
  }
  const days: { day: string; hits: Hit[] }[] = [];
  for (const hit of hits) {
    const word = changedOn(hit.updated, clock) ?? "no date";
    const day = word.charAt(0).toUpperCase() + word.slice(1);
    if (days.at(-1)?.day === day) days.at(-1)!.hits.push(hit);
    else days.push({ day, hits: [hit] });
  }
  return days.map(({ day, hits: ofDay }, index) => (
    <section key={`${index} ${day}`}>
      <h3 className={styles.day}>{day}</h3>
      <ul className={styles.rows}>
        {ofDay.map((hit) => (
          <li key={hit.ref}>
            <RowEntry hit={hit} folders={folders} aside="kind" />
          </li>
        ))}
      </ul>
    </section>
  ));
}

/** Grey in the shape of a list. */
export function ListPlaceholder({ look, first }: { look: Look; first?: boolean }) {
  const widths = [64, 48, 58, 40, 52, 60, 44, 56];
  if (look === "cards" || look === "tiles" || look === "panels")
    return (
      <Grey first={first} className={styles[look]}>
        {widths.map((width, entry) =>
          look === "cards" ? (
            <span key={entry} className={styles.card}>
              <span className={styles.disc} />
              <span>
                <b>
                  <Line width={width * 2} />
                </b>
                <span className={styles.small}>
                  <Line width={width} />
                </span>
              </span>
            </span>
          ) : look === "tiles" ? (
            <span key={entry} className={styles.tile}>
              <span className={styles.preview} />
              <b>
                <Line width={width * 2} />
              </b>
              <span className={styles.small}>
                <Line width={width} />
              </span>
            </span>
          ) : (
            <span key={entry} className={styles.panel}>
              <span />
              <b>
                <Line width={width * 2} />
              </b>
              <span>
                <Line width={width * 4} />
              </span>
            </span>
          )
        )}
      </Grey>
    );
  return (
    <Grey first={first} className={styles.rows}>
      {widths.map((width, entry) => (
        <span key={entry} className={styles.row}>
          <span className={styles.rowText}>
            <Line width={width * 6} />
          </span>
          <span className={styles.small}>
            <Line width={60} />
          </span>
        </span>
      ))}
    </Grey>
  );
}

/**
 * The pages of one view, the last changed first. The memory gives the next ones by a mark in its
 * answer, so the way forward grows with each step and the way back needs no new read.
 */
export function PageList({
  view,
  query = "",
  look,
  folders,
  total = null,
  keep,
  what,
  empty = "None yet.",
}: {
  view: LibraryView;
  query?: string;
  look: Look;
  folders: Folders;
  /** The memory's own count of this view. */
  total?: number | null;
  /** Which pages of the answer belong to this list, where the memory gives others too. */
  keep?: (hit: Hit) => boolean;
  /** The list, in the sentence that says that it cannot be read. */
  what: string;
  empty?: string;
}) {
  const { library } = useHome();
  const first = { view, ...(query && { query }) };
  const [steps, setSteps] = useLibraryPlace<Step[]>(`steps ${JSON.stringify(first)}`, []);
  const bodyOf = ({ continuation, until }: Step) => ({
    ...first,
    ...(continuation && { continuation }),
    ...(until && { until }),
  });
  const begin = steps.at(-1) ?? FIRST_STEP;
  const start = useLibraryRead<LibraryPages>("pages", bodyOf(begin), {
    refresh: steps.length === 0,
  });
  const { step, page } = pageFrom(
    begin,
    (at) => {
      const held = library.get(keyOf("pages", bodyOf(at)));
      return held?.state === "live" ? (held.value as LibraryPages) : null;
    },
    { query, total, keep }
  );
  const body = bodyOf(step);
  const read = useLibraryRead<LibraryPages>("pages", body, { refresh: false });
  const box = useRef<HTMLDivElement>(null);
  /** To another page of the list: the eye and the keyboard go to where it begins. */
  const turn = (to: Step[]) => {
    setSteps(to);
    box.current?.focus({ preventScroll: true });
    box.current?.scrollIntoView({ block: "start" });
  };
  const [tried, setTried] = useState("");
  /** The memory's mark goes out of date, so after a second failure the list begins again. */
  const again = () => {
    const question = keyOf("pages", body);
    if (tried === question && steps.length > 0) {
      library.forget("pages", first);
      return turn([]);
    }
    if (tried === question && step !== begin) start.again();
    setTried(question);
    read.again();
  };
  const next = page?.next ?? null;
  const last = page && step.before !== null ? step.before + page.hits.length : null;
  const known = total !== null && last !== null && total >= last && !query;
  return (
    <div
      ref={box}
      className={styles.list}
      role="region"
      aria-label={query ? "What was found" : what}
      aria-busy={read.state === "loading"}
      tabIndex={-1}
    >
      {read.state === "loading" || (read.state === "live" && !page) ? (
        <>
          <StillLoading>{query ? "Searching your memory…" : "Still loading…"}</StillLoading>
          <ListPlaceholder look={look} />
        </>
      ) : read.state === "failed" ? (
        <OutOfReach what={what} again={again} />
      ) : (
        <LivePart
          page={page!}
          partial={read.value.partial}
          behind={read.value.behind ?? false}
          look={look}
          folders={folders}
          findIn={keep ? "Find on the first page of Library" : "Find"}
          none={query ? "Nothing found." : steps.length > 0 ? "That was the last page." : empty}
        />
      )}
      {(steps.length > 0 || next) && (
        <nav className={styles.pager} aria-label="Pages of this list">
          <button
            type="button"
            aria-label="Previous page"
            disabled={steps.length === 0}
            onClick={() => turn(steps.slice(0, -1))}
          >
            <Arrow back />
          </button>
          <span aria-current="page">{count(steps.length + 1)}</span>
          <button
            type="button"
            aria-label="Next page"
            disabled={!next}
            onClick={() => next && turn([...steps, next])}
          >
            <Arrow />
          </button>
          {last !== null && page!.hits.length > 0 && (
            <span className={styles.small}>
              {count(step.before! + 1)} to {count(last)}
              {known && ` of ${count(total)}`}
            </span>
          )}
        </nav>
      )}
    </div>
  );
}

function LivePart({
  page: { hits, lacks },
  partial,
  behind,
  look,
  folders,
  findIn,
  none,
}: {
  page: Turned;
  partial: boolean;
  behind: boolean;
  look: Look;
  folders: Folders;
  /** The search that reaches what this list cannot show. */
  findIn: string;
  none: string;
}) {
  const { clock } = useHome();
  return (
    <>
      {/* The room of the waiting line, so that the list stands where its grey stood. */}
      <p className={styles.late} role="status">
        {partial
          ? "Some pages could not be read, so this list may be incomplete."
          : lacks === "narrower"
            ? "More may match. Try a narrower phrase."
            : lacks === "rest"
              ? `More is saved than this list can show. ${findIn} reaches the rest.`
              : lacks
                ? `This list may not show everything that was changed ${onDay(lacks.day, clock)}. ${findIn} reaches the rest.`
                : behind
                  ? "Your memory is still sorting what was saved last, so it may not be here yet."
                  : ""}
      </p>
      {hits.length > 0 ? (
        <Entries hits={hits} look={look} folders={folders} />
      ) : (
        <p className={styles.empty}>{partial || lacks ? "Nothing to show here." : none}</p>
      )}
    </>
  );
}

/** "today", "yesterday" or "on 14 June". */
function onDay(day: string, clock: Clock): string {
  const word = changedOn(day, clock) ?? day;
  return /^\d/.test(word) ? `on ${word}` : word;
}

function Arrow({ back = false }: { back?: boolean }) {
  return (
    <svg width="9" height="14" viewBox="0 0 8 12" aria-hidden="true">
      <path
        d={back ? "M6.5 1l-5 5 5 5" : "M1.5 1l5 5-5 5"}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  );
}
