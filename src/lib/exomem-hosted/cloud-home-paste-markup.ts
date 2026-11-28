import type { Root, RootContent } from "mdast";
import { homePasteHasWebScheme } from "../exomem/cloud-home-paste-contract";
import { parseExomemMarkdown } from "../exomem/markdown";

// The Source writer stores Markdown. Use the Viewer's parser so decoded link
// targets and GFM autolinks cannot bypass the text-only route.
export function homePasteHasUnsupportedMarkup(text: string): boolean {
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
