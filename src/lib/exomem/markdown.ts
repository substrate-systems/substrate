import { type Data, type Processor, unified } from "unified";
import { toString } from "mdast-util-to-string";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { ListItem, Root, RootContent } from "mdast";

const parser = unified().use(remarkParse).use(remarkGfm);

export function parseExomemMarkdown(body: string): Root {
  return parser.parse(body) as Root;
}

/** Deeper and wider than anybody writes: a few signs can ask for a page that ends the tab. */
const DEEPEST = 100;
const MOST_CELLS = 20_000;

/** Null for a text that is better shown as it is written than drawn: too much, or an error. */
export function drawable(body: string, parse: (body: string) => Root): Root | null {
  let cells = 0;
  const fits = (node: Root | RootContent, depth = 0): boolean => {
    if (node.type === "table") cells += node.children.length * widthOf(node);
    return (
      depth <= DEEPEST &&
      cells <= MOST_CELLS &&
      (!("children" in node) || node.children.every((child) => fits(child, depth + 1)))
    );
  };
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
const inWord = (code: number | null) =>
  code !== null && code > 0 && /[\p{L}\p{N}]/u.test(String.fromCodePoint(code));
/** The sign in 12*3*4, which Markdown reads as the beginning of italics. */
const times: Extension = {
  text: {
    42: {
      name: "times",
      tokenize(effects, ok, nok) {
        const between = inWord(this.previous);
        return (code) => {
          if (!between) return nok(code);
          effects.enter("data");
          effects.consume(code);
          effects.exit("data");
          return (next) => (inWord(next) ? ok(next) : nok(next));
        };
      },
    },
  },
};

/** What Markdown takes out of a text instead of showing it: these signs stay words. */
function keepSigns(this: Processor) {
  (this.data().micromarkExtensions ??= []).push(times, {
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
  });
}
const everyWord = unified().use(remarkParse).use(remarkGfm).use(keepSigns);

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
