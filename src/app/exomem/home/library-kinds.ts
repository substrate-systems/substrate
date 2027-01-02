import { productHref } from "@/lib/exomem/product-href";
import type { LibraryView } from "@/lib/exomem-hosted/cloud-library";
import { type Clock, dayMonth, dayMonthYear, dayWord } from "./home-format";

/** What the approved Home calls a kind: one page of it, and many. */
const WORDS: Record<string, readonly [string, string]> = {
  person: ["Person", "People"],
  organization: ["Organisation", "Organisations"],
  equipment: ["Equipment", "Equipment"],
  library: ["Library", "Libraries"],
  media: ["Media", "Media"],
  "media-brand": ["Media brand", "Media brands"],
  entity: ["Entity", "Entities"],
  source: ["Source", "Sources"],
  evidence: ["Evidence", "Evidence"],
  image: ["Picture", "Pictures"],
  pdf: ["PDF", "PDFs"],
  docx: ["Document", "Documents"],
  xlsx: ["Spreadsheet", "Spreadsheets"],
  email: ["Email", "Emails"],
  audio: ["Recording", "Recordings"],
  video: ["Video", "Videos"],
  html: ["Web page", "Web pages"],
  text: ["Text", "Text"],
};

export const FILE_KINDS = [
  "image",
  "pdf",
  "docx",
  "xlsx",
  "email",
  "audio",
  "video",
  "html",
  "text",
] as const;
type FileKind = (typeof FILE_KINDS)[number];
const isFileKind = (kind: string): kind is FileKind =>
  (FILE_KINDS as readonly string[]).includes(kind);

/** Notes in the approved Home's order; a kind that a memory added comes after them. */
export const NOTE_KINDS = [
  "insight",
  "research-note",
  "failure",
  "pattern",
  "experiment",
  "production-log",
  "recipe",
  "procedure",
];

/** "vault.garden-log" is "Garden log". */
export function readable(key: string): string {
  const words = key
    .replace(/^vault\./, "")
    .replace(/[-_]+/g, " ")
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** `label` is the memory's own name of a kind, for one that this page does not know. */
export function kindWord(kind: string, many = false, label?: string | null): string {
  if (Object.hasOwn(WORDS, kind)) return WORDS[kind][many ? 1 : 0];
  const one = label || readable(kind);
  if (!many || /s$/i.test(one)) return one;
  return /[^aeiou]y$/i.test(one) ? `${one.slice(0, -1)}ies` : `${one}s`;
}

export type Kind = {
  view: LibraryView;
  title: string;
  icon: string;
  look: "rows" | "cards" | "tiles" | "panels";
  /** The kind that this one is a part of, by its address. */
  within?: { address: string; title: string };
};

const LIST = { topics: "Topics", projects: "Projects" } as const;
export type NameList = keyof typeof LIST;
export const nameListTitle = (list: NameList) => LIST[list];

/**
 * A page of Library. A name that a memory made itself, such as a topic's, stands behind the "#":
 * that part of an address stays in the browser, so no request and no log carries it.
 */
export const libraryHref = (address = "", name?: string): string =>
  productHref(`/exomem/home/library${address && `/${address}`}`) + (name ? `#${name}` : "");

/** The list of one kind of note. Only the kinds that every memory has are words of an address. */
export const noteKindHref = (key: string): string =>
  NOTE_KINDS.includes(key) ? libraryHref(key) : libraryHref("other", key);

/** The lists of which the address says only what they are, and the name behind it which one. */
const ONE_OF = {
  topic: { of: "topic", within: { address: "topics", title: "Topics" } },
  project: { of: "project", within: { address: "projects", title: "Projects" } },
  entity: { of: "entities", within: { address: "entities", title: "Entities" } },
  other: { of: "type", within: undefined },
} as const;
const isOneOf = (group: string): group is keyof typeof ONE_OF => Object.hasOwn(ONE_OF, group);

/**
 * The title until the memory has confirmed the name: a prepared link can carry any words, so they
 * never stand alone as a heading.
 */
function unconfirmed(of: "topic" | "project" | "entities" | "type", name: string): string {
  if (of === "topic" || of === "project") return `${readable(of)} “${readable(name)}”`;
  return Object.hasOwn(WORDS, name) ? kindWord(name, true) : `Kind “${readable(name)}”`;
}

/** Whether Library has this address. The server asks; it never sees the name behind it. */
export const isLibraryAddress = (address: readonly string[]): boolean =>
  kindAt(address, "name") !== null;

/**
 * What an address under Library shows: a list of names, or a list of pages. The address is the
 * reader's own input, so an unknown one is null, and a kind that a memory lacks lists nothing.
 */
export function kindAt(address: readonly string[], name: string): NameList | Kind | null {
  const [group, part, ...rest] = address;
  if (!group || rest.length > 0) return null;
  if (group === "sources" || group === "evidence" || group === "files") {
    if (part !== undefined && !isFileKind(part)) return null;
    const title = { sources: "Sources", evidence: "Evidence", files: "Files" }[group];
    return {
      view: { of: group, ...(part && { file: part }) },
      title: part ? kindWord(part, true) : title,
      icon: part ?? (group === "evidence" ? "evidence" : "source"),
      look: "tiles",
      ...(part && { within: { address: group, title } }),
    };
  }
  if (part !== undefined) return null;
  if (group === "topics" || group === "projects") return group;
  if (group === "entities")
    return { view: { of: "entities" }, title: "Entities", icon: "entity", look: "cards" };
  if (isOneOf(group)) {
    if (!/^[a-z0-9][\w.-]{0,127}$/i.test(name)) return null;
    const { of, within } = ONE_OF[group];
    return {
      view:
        of === "entities"
          ? { of, kind: name }
          : of === "type"
            ? { of, type: name }
            : { of, key: name },
      title: unconfirmed(of, name),
      icon: of === "topic" || of === "project" ? of : name,
      look: of === "entities" ? "cards" : "rows",
      within,
    };
  }
  if (group === "profiles" || group === "skills") {
    const type = group.slice(0, -1);
    return { view: { of: "type", type }, title: readable(group), icon: type, look: "panels" };
  }
  return NOTE_KINDS.includes(group)
    ? {
        view: { of: "type", type: group },
        title: kindWord(group, true),
        icon: group,
        look: "rows",
      }
    : null;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Seven letters and a check of four, as the memory makes them; "plan.md" is a file's name. */
const SHORT_ID = /^[a-z0-9]{7}\.[a-z0-9]{4}$/;

/** A page's own address, or null for a page that the memory names only by its path. */
export function pageHref(ref: string): string | null {
  const id = ref.replace(/^(?:evermatter|exomem):\/\/memory\//, "").replace(/[?#].*$/, "");
  return UUID.test(id) || (id === ref && SHORT_ID.test(id))
    ? productHref(`/exomem/home/page/${id}`)
    : null;
}

/** The page that an address names, in the memory's own words. */
export function pageRef(id: string): string | null {
  if (UUID.test(id)) return `evermatter://memory/${id}`;
  return SHORT_ID.test(id) ? id : null;
}

/** A title without the word that the memory puts before a file's name. */
export const shownTitle = (title: string | null) =>
  title?.replace(/^(?:Evidence|Source): /, "") || "Untitled";

/**
 * The tags and the anchor behind a labelled line. An excerpt joins its lines with spaces, so " - "
 * is a dash or the next line: the first marks before one of them, a heading or the end belong to it.
 */
const MARKS_AFTER_A_LINE =
  /(?:(?:\s#\p{L}[\p{L}\p{N}_/-]*)+(?:\s\^[A-Za-z][A-Za-z0-9-]{2,})?|\s\^[A-Za-z][A-Za-z0-9-]{2,})(?=\s*(?:$|\n)|\s+(?:-|#{1,6})\s)/u;

/** An excerpt as one plain line, without the title that stands above it. */
export function plainExcerpt(excerpt: string | null, title: string | null): string | null {
  // One line on the page shows far less than this.
  let text = (excerpt ?? "")
    .slice(0, 2_000)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/^\s*#+\s*/, "")
    .trim();
  for (const known of [title, shownTitle(title)])
    if (
      known &&
      text.toLowerCase().startsWith(known.toLowerCase()) &&
      // "Tea" is not the start of "Teapots".
      !/^[\p{L}\p{N}]/u.test(text.slice(known.length))
    )
      text = text.slice(known.length).trim();
  // What the memory wrote about a file, such as its path and checksum, says nothing of its words.
  if (/^(?:> )?Copied from `|^(?:#+ )?Capture\s+- Original filename: /.test(text)) return null;
  text = text
    // The name of the first section says less than its words.
    .replace(/^#+\s+[\p{Lu}][\w ]{2,22}?\s+(?=[\p{Lu}"“])/u, "")
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]?\]?/g, "$1")
    // What an assistant writes around a line: "- [open_question] Which wax? #wick ^wax".
    .replace(
      /(^|\s)- \[(?!x\])(\p{L}[\p{L}\p{N}_ ,-]*)\]\s+((?:(?!\s- \[)[^])*)/giu,
      (_all, before: string, label: string, line: string) =>
        `${before}${label.replaceAll("_", " ")}: ${line.replace(MARKS_AFTER_A_LINE, "")}`
    )
    .replace(/[*`>#]+/g, "")
    .replace(/\s+/g, " ")
    .replace(/^- /, "")
    .trim();
  return text || null;
}

/** "today", "yesterday", "14 June" or "14 June 2025". A bare date is that day in every zone. */
export function changedOn(updated: string | null, clock: Clock): string | null {
  if (!updated) return null;
  const moment = /^\d{4}-\d{2}-\d{2}$/.test(updated) ? `${updated}T12:00:00` : updated;
  if (Number.isNaN(Date.parse(moment))) return null;
  const word = dayWord(moment, clock);
  return word === dayMonth(moment, clock.timeZone) &&
    new Date(moment).getFullYear() !== new Date(clock.now).getFullYear()
    ? dayMonthYear(moment, clock.timeZone)
    : word;
}
