import assert from "node:assert/strict";
import { it } from "node:test";
import { importedText } from "../library-source";

const page = (path: string, text: string, fence = "```") =>
  [
    "# Kite chat",
    "",
    `> Copied from \`${path}\` by Evermatter adoption. The original remains unchanged.`,
    "",
    "## Original Metadata",
    "",
    `- Original path: \`${path}\``,
    "- Bytes: 12",
    "",
    "## Capture",
    "",
    fence,
    text,
    fence,
    "",
  ].join("\n");

it("an imported text stands apart from what the memory wrote about its file", () => {
  const chat = "**You**\n\nWhich kite?\n\n## Capture\n\nA red one.\n";
  assert.deepEqual(importedText(page("in/kite.md", chat)), {
    text: chat,
    markdown: true,
    about: "\n## Original Metadata\n\n- Original path: `in/kite.md`\n- Bytes: 12\n",
  });
  // A text with a fence of its own stands between longer ones.
  const code = "Run this:\n\n```\nfly()\n```";
  assert.equal(importedText(page("in/kite.md", code, "````"))?.text, code);
  assert.equal(importedText(page("in/kite.txt", "1 < 2"))?.markdown, false);
});

it("the first part of a long import has no closing fence, and its text is kept whole", () => {
  const part = page("in/kite.md", "First words").split("First words")[0] + "First words of ma";
  assert.equal(importedText(part)?.text, "First words of ma");
});

it("a page that the memory did not import is left as it is", () => {
  assert.equal(importedText("# Kite\n\n## Capture\n\n```\nfly()\n```\n"), null);
  assert.equal(importedText(`A note about imports.\n\n${page("in/kite.md", "x")}`), null);
  assert.equal(importedText(""), null);
});
