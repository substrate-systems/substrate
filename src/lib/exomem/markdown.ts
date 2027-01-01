import { type Processor, unified } from "unified";
import { toString } from "mdast-util-to-string";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Root, RootContent } from "mdast";

const parser = unified().use(remarkParse).use(remarkGfm);

export function parseExomemMarkdown(body: string): Root {
  return parser.parse(body) as Root;
}

/** Deeper than anybody writes. */
const DEEPEST = 100;
const tooDeep = (node: object, depth = 0): boolean =>
  depth > DEEPEST ||
  ("children" in node && (node.children as object[]).some((child) => tooDeep(child, depth + 1)));

/** Null for a text of endless quotes or lists in each other, which ends the parser or the page. */
export function shallow(body: string, parse: (body: string) => Root): Root | null {
  try {
    const tree = parse(body);
    return tooDeep(tree) ? null : tree;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

/** What Markdown takes out of a text instead of showing it: these signs stay words. */
function keepSigns(this: Processor) {
  (this.data().micromarkExtensions ??= []).push({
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
/** The name of a programming language after a fence, which needs no place on the page. */
const LANGUAGE = /^[a-z0-9+#.-]{0,20}$/;
/** A link that Home opens. Of every other one the page shows where it leads. */
const OPENS = /^(?:https?:\/\/|mailto:|(?:evermatter|exomem):\/\/memory\/)/i;
const named = (name: string, beside: (string | null | undefined)[]) =>
  [name, beside.some(Boolean) && `(${beside.filter(Boolean).join(", ")})`]
    .filter(Boolean)
    .join(" ");
const everyWord = unified().use(remarkParse).use(remarkGfm).use(keepSigns);

/**
 * A text that was not written for Home, such as a saved chat: whatever it holds is shown. An
 * unclosed `<script>` would otherwise hide the rest of the chat, and `<first name>` itself.
 */
export function parseEveryWord(body: string): Root {
  const tree = everyWord.parse(body) as Root;
  const keep = (node: Root | RootContent) => {
    if (node.type === "table") {
      // Only as many cells of a row are drawn as the first row has.
      const width = Math.max(...node.children.map(({ children }) => children.length));
      node.align = Array.from({ length: width }, (_, cell) => node.align?.[cell] ?? null);
    } else if (node.type === "code" && (node.meta || !LANGUAGE.test(node.lang ?? "")))
      node.value = `${[node.lang, node.meta].filter(Boolean).join(" ")}\n${node.value}`;
    else if (node.type === "image")
      // The picture itself is never fetched. One that stands in the text as data has no name to show.
      node.alt = named(node.alt ?? "", [/^data:/i.test(node.url) ? "" : node.url, node.title]);
    if ("children" in node) node.children.forEach(keep);
    if (node.type !== "link") return;
    const shown = toString(node);
    const beside = [
      shown === node.url || (shown && OPENS.test(node.url)) ? "" : node.url,
      node.title,
    ];
    const value = named("", beside);
    if (value) node.children.push({ type: "text", value: shown ? ` ${value}` : value });
  };
  keep(tree);
  return tree;
}
