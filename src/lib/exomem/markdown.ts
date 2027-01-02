import { type Data, type Processor, unified } from "unified";
import { toString } from "mdast-util-to-string";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { ListItem, Paragraph, Root, RootContent } from "mdast";

const parser = unified().use(remarkParse).use(remarkGfm);

export function parseExomemMarkdown(body: string): Root {
  return parser.parse(body) as Root;
}

/** Deeper and wider than anybody writes: a few signs can ask for a page that ends the tab. */
const DEEPEST = 100;
const MOST_EMPTY_CELLS = 20_000;
/** The parser compares such signs with one another, so a few times more of them take minutes. */
const MOST_SIGNS = 15_000;

/**
 * A line of this many signs for a quote or a list takes the parser longer with every sign. A line
 * of nothing but "-" or "*" is a rule across the page, which costs nothing.
 */
const DEEP_LINE =
  /^(?![ \t]*(?:-[- \t]*|\*[* \t]*)$)[ \t]*(?:(?:>|(?:[-+*]|\d{1,9}[.)])[ \t])[ \t]*){101}/m;

/** Null for a text that is better shown as it is written than drawn: too much, or an error. */
export function drawable(body: string, parse: (body: string) => Root): Root | null {
  let cells = 0;
  const fits = (node: Root | RootContent, depth = 0): boolean => {
    if (node.type === "table") {
      const width = widthOf(node);
      for (const { children } of node.children) cells += width - children.length;
    }
    return (
      depth <= DEEPEST &&
      cells <= MOST_EMPTY_CELLS &&
      (!("children" in node) || node.children.every((child) => fits(child, depth + 1)))
    );
  };
  if (body.split(/[|*~_]/, MOST_SIGNS + 1).length > MOST_SIGNS) return null;
  if (DEEP_LINE.test(body)) return null;
  try {
    const tree = parse(body);
    return fits(tree) ? tree : null;
  } catch {
    return null;
  }
}

const widthOf = (table: Extract<RootContent, { type: "table" }>) =>
  table.children.reduce((most, { children }) => Math.max(most, children.length), 0);

/** Where a link of a note leads: to a page of the memory, to an address, or nowhere from here. */
export function leadsTo(href: string): "page" | "address" | null {
  if (!URL.canParse(href)) return null;
  const { protocol, hostname } = new URL(href);
  if (["evermatter:", "exomem:"].includes(protocol) && hostname === "memory") return "page";
  // Only these URL protocols are navigable; note content cannot select executable schemes.
  return ["https:", "http:", "mailto:"].includes(protocol) ? "address" : null;
}

type Extension = NonNullable<Data["micromarkExtensions"]>[number];
type State = (code: number | null) => State | undefined;
const inWord = (code: number | null) =>
  code !== null && code > 0 && /[\p{L}\p{N}]/u.test(String.fromCodePoint(code));
const isDigit = (code: number | null) => code !== null && code >= 48 && code <= 57;
/** The signs in 12*3*4, 2**10 and 5~~8, which Markdown reads as the marks of italics and the like. */
const between: Extension["text"] & object = {};
for (const sign of [42, 126])
  between[sign] = {
    name: "between",
    tokenize(effects, ok, nok) {
      const before = this.previous;
      let length = 0;
      const signs: State = (code) => {
        if (code === sign) {
          length += 1;
          effects.consume(code);
          return signs;
        }
        effects.exit("data");
        // Two signs without a number beside them are bold, also where the next word touches them.
        const kept = inWord(code) && (length === 1 || isDigit(before) || isDigit(code));
        return kept ? ok(code) : nok(code);
      };
      return (code) => {
        if (!inWord(before)) return nok(code);
        effects.enter("data");
        return signs(code);
      };
    },
  };

/** What Markdown takes out of a text instead of showing it: these signs stay words. */
function keepSigns(this: Processor) {
  (this.data().micromarkExtensions ??= []).push(
    { text: between },
    {
      disable: {
        null: [
          "htmlFlow",
          "htmlText",
          "definition",
          "gfmFootnoteDefinition",
          "gfmFootnoteCall",
          "gfmPotentialFootnoteCall",
        ],
      },
    }
  );
}
const everyWord = unified().use(remarkParse).use(remarkGfm, { singleTilde: false }).use(keepSigns);

/** The name of a programming language after a fence, which needs no place on the page. */
const LANGUAGE = /^[a-z0-9+#.-]{0,20}$/;
const named = (name: string, beside: (string | null | undefined)[]) =>
  [name, beside.some(Boolean) && `(${beside.filter(Boolean).join(", ")})`]
    .filter(Boolean)
    .join(" ");

/**
 * A text that was not written for Home, such as a saved chat: whatever it holds is shown, with its
 * own numbers and lines. An unclosed `<script>` would otherwise hide the rest of the chat.
 */
export function parseEveryWord(body: string): Root {
  const tree = everyWord.parse(body) as Root;
  const numberOf = (item: ListItem) =>
    Number.parseInt(body.slice(item.position!.start.offset, item.position!.end.offset), 10);
  const keep = (node: Root | RootContent) => {
    if (node.type === "table") {
      // Only as many cells of a row are drawn as the first row has.
      const width = widthOf(node);
      node.align = Array.from({ length: width }, (_, cell) => node.align?.[cell] ?? null);
    } else if (node.type === "code" && (node.meta || !LANGUAGE.test(node.lang ?? "")))
      node.value = `${[node.lang, node.meta].filter(Boolean).join(" ")}\n${node.value}`;
    else if (node.type === "image") {
      // The picture itself is never fetched. One that stands in the text as data has no address.
      const address = /^data:/i.test(node.url) ? "" : node.url;
      node.alt = named(node.alt ?? "", [address, node.title]) || "(picture)";
    } else if (node.type === "list" && node.ordered) {
      const numbers = node.children.map(numberOf);
      // A list that says 1, 1, 1 leaves the counting to the reader's page. Any other has counted.
      if (numbers.some((number) => number !== 1))
        node.children.forEach((item, place) => {
          item.data = { ...item.data, hProperties: { value: numbers[place] } };
        });
    }
    if (!("children" in node)) return;
    node.children.forEach(keep);
    // A line of the text stays a line, as in a list that somebody typed without signs.
    const lines = (child: RootContent): RootContent[] =>
      child.type === "text"
        ? child.value
            .split("\n")
            .flatMap((value, line): RootContent[] => [
              ...(line ? [{ type: "break" } as const] : []),
              { type: "text", value },
            ])
        : [child];
    node.children = (node.children as RootContent[]).flatMap(lines) as typeof node.children;
    if (node.type !== "link") return;
    const shown = toString(node);
    const beside = [shown === node.url || (shown && leadsTo(node.url)) ? "" : node.url, node.title];
    const value = named("", beside);
    if (value) node.children.push({ type: "text", value: shown ? ` ${value}` : value });
  };
  keep(tree);
  return tree;
}

/** [[People/Ada Example|Ada]], as one page of the memory names another. */
const PAGE_NAME = /!?\[\[([^[\]|\n]+)(?:\|([^[\]\n]+))?\]\]/g;
const pageName = (_all: string, page: string, name?: string) =>
  name?.trim() ||
  page
    // A part of that page, as in [[Wax#Drying]]. "Track #1" and "C# in depth" are names.
    .replace(/(?<=\S)#(?=[^\s/])[^]*$/, "")
    .split("/")
    .at(-1)!
    .replace(/\.md$/, "")
    .trim() ||
  page;
/** "[open question] " at the start of a line says what the line is. */
const LABEL = /^\[(\p{L}[\p{L}\p{N}_ ,-]*)\][ \t]+/u;
const TAG = /^#[\p{L}_][\p{L}\p{N}_/-]*$/u;
/** From three letters on: "^2" and "^C" are what somebody wrote. */
const ANCHOR = /^\^[A-Za-z][A-Za-z0-9-]{2,}$/;
/** "derived_from [[Wax]]", a line that says how two pages belong together. */
const RELATION = /^[a-z]+(?:(?:_[a-z]+)+(?=:? \[\[)|(?=:? \[\[[^[\]]+\]\]\s*$))/;
const sentence = (words: string) =>
  // "pH" stays as it is.
  words.replace(/^\p{Ll}(?!\p{Lu})/u, (letter) => letter.toUpperCase());

/** Without the signs for a machine at the end of a line: "#code ^retry-windows". */
function withoutMarks(line: string, tags: boolean): string {
  let text = line.trimEnd();
  const cut = (mark: RegExp) => {
    const from = text.lastIndexOf(" ");
    if (from < 0 || !mark.test(text.slice(from + 1))) return false;
    text = text.slice(0, from).trimEnd();
    return true;
  };
  cut(ANCHOR);
  if (!tags) return text;
  // What stands in brackets after the tags is part of what was said.
  const aside = / \([^()]*\)$/.exec(text)?.[0] ?? "";
  text = text.slice(0, text.length - aside.length);
  while (cut(TAG));
  return text + aside;
}

/**
 * A page of the memory, as a person reads it. Assistants write labels, tags, anchors and the names
 * of other pages with signs of their own, which Markdown would show as they are.
 */
export function parseKeptPage(body: string): Root {
  const tree = parseExomemMarkdown(body);
  const readItem = (item: ListItem, before: string | null): string | null => {
    const [first, ...rest] = item.children;
    const start = first?.type === "paragraph" ? first.children[0] : undefined;
    if (first?.type !== "paragraph" || start?.type !== "text") return null;
    start.value = start.value.replace(RELATION, (word) => sentence(word.replaceAll("_", " ")));
    const label = typeof item.checked === "boolean" ? null : LABEL.exec(start.value);
    if (!label) return null;
    start.value = start.value.slice(label[0].length);
    const end = first.children.at(-1)!;
    if (end.type === "text") end.value = withoutMarks(end.value, true);
    const word = sentence(label[1].trim().replaceAll("_", " "));
    const part = (name: string, children: unknown[], mark: object = {}) =>
      ({
        type: "paragraph",
        data: { hName: name, hProperties: mark },
        children,
      }) as Paragraph;
    item.data = { hProperties: { dataKept: "" } };
    item.children = [
      // A label like the one above it is read aloud, but not shown again.
      part("b", [{ type: "text", value: word }], word === before ? { dataAgain: "" } : {}),
      part("div", [...first.children, ...rest]),
    ];
    return word;
  };
  const read = (node: Root | RootContent) => {
    if (node.type === "list" && !node.ordered) {
      let before: string | null = null;
      for (const item of node.children) before = readItem(item, before);
    } else if (node.type === "heading") {
      const end = node.children.at(-1);
      if (end?.type === "text") end.value = withoutMarks(end.value, false);
    } else if (node.type === "text") node.value = node.value.replace(PAGE_NAME, pageName);
    if ("children" in node) node.children.forEach(read);
  };
  read(tree);
  return tree;
}
