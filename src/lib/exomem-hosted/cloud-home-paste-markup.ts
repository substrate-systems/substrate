import { runInNewContext } from "node:vm";
import type { Root, RootContent } from "mdast";
import { homePasteHasWebScheme } from "../exomem/cloud-home-paste-contract";
import { parseExomemMarkdown } from "../exomem/markdown";

// The parser's time grows faster than the text: 16 KiB of nested containers or emphasis runs
// takes seconds and can overflow the stack. A grammar-shaped pre-check misses forms such as
// footnote definitions, so the parse itself is bounded. vm's timeout terminates the synchronous
// parse, and the server keeps running.
const PARSE_BUDGET_MS = 1_000;

function hasUnsupportedMarkup(text: string): boolean {
  const nodes: (Root | RootContent)[] = [parseExomemMarkdown(text)];
  while (nodes.length) {
    const node = nodes.pop()!;
    if (node.type === "html") return true;
    if ("url" in node && (homePasteHasWebScheme(node.url) || node.url.startsWith("//")))
      return true;
    if (node.type === "text" && homePasteHasWebScheme(node.value)) return true;
    if ("children" in node) nodes.push(...node.children);
  }
  return false;
}

// The Source writer stores Markdown. Use the Viewer's parser so decoded link
// targets and GFM autolinks cannot bypass the text-only route.
export function homePasteMarkup(text: string): "plain" | "markup" | "too_complex" {
  try {
    const found = runInNewContext(
      "check(text)",
      { check: hasUnsupportedMarkup, text },
      { timeout: PARSE_BUDGET_MS }
    ) as boolean;
    return found ? "markup" : "plain";
  } catch {
    // A timeout or a stack overflow: the text was not checked, so it is not sent.
    return "too_complex";
  }
}
