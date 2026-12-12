import { stdin, stdout } from "node:process";
import type { Root, RootContent } from "mdast";
import {
  homePasteHasWebAddress,
  homePasteHasWebDestination,
} from "../exomem/cloud-home-paste-web-address";
import { parseExomemMarkdown } from "../exomem/markdown";

function check(text: string) {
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
