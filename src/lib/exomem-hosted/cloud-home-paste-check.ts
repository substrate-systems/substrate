import { stdin, stdout } from "node:process";
import type { Root, RootContent } from "mdast";
import { decodeString } from "micromark-util-decode-string";
import {
  homePasteHasWebAddress,
  homePasteHasWebDestination,
} from "../exomem/cloud-home-paste-web-address";
import { parseExomemMarkdown } from "../exomem/markdown";

// Home refuses web addresses only while the Source writer cannot store them safely. When the writer
// validates URLs itself, remove this checker with its build:home-paste-check script, its use in
// dev:next, build and vercel-build, and its entry in the test workflow's next-build archive.
function check(text: string) {
  // Markdown leaves entity spellings in literal nodes. The writer still receives those bytes.
  if (homePasteHasWebAddress(decodeString(text))) return "markup";
  const nodes: (Root | RootContent)[] = [parseExomemMarkdown(text)];
  while (nodes.length) {
    const node = nodes.pop();
    if (!node) break;
    if (node.type === "html") return "markup";
    if ("url" in node && homePasteHasWebDestination(node.url)) return "markup";
    if (node.type === "text" && homePasteHasWebAddress(node.value)) return "markup";
    if ("children" in node) nodes.push(...node.children);
  }
  return "plain";
}

let text = "";
stdin.setEncoding("utf8");
for await (const chunk of stdin) text += chunk;
try {
  stdout.write(check(text));
} catch {
  stdout.write("too_complex");
}
