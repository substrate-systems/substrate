import assert from "node:assert/strict";
import { it } from "node:test";
import { renderToString } from "react-dom/server";
import { NoteMarkdown } from "../note-markdown";

const draw = (body: string, everyWord = true) =>
  renderToString(
    <NoteMarkdown body={body} title="Kites" everyWord={everyWord} onRead={() => {}} />
  );
/** What a person reads: the page without its tags. */
const read = (body: string) =>
  draw(body)
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
const words = (text: string): string[] => text.match(/[\p{L}\p{N}]+/gu) ?? [];

// Catches a saved chat whose end, or whose single words, were missing without a sign of it.
for (const [name, text] of Object.entries({
  "an unclosed script": "**You**\n\n<script>\nWhy does it fall?\n\n**App**\n\nThe tail is short.",
  "an unclosed comment": "First\n\n<!-- a remark\n\nThen the rest\n\nand the end",
  "an unclosed server tag": "First\n\n<?php\n\nThen the rest",
  "a name between brackets": "Dear <first name>, we fly <b>on</b> Friday.",
  "a block": "First\n\n<details>\n<summary>Times</summary>\n10:31\n</details>\n\nLast",
  "a line that reads as a link's address": "[High water]: 10:31\n\nAsk for [High water] again.",
  "a footnote that nothing names": "The kite[^1] flies.\n\n[^2]: The red one.",
  "a row with too many cells": "| Kite | Wind |\n| --- | :-: |\n| Red | Four | or five |",
  "words on the line of a fence": "```sh title of it\nfly()\n```",
  pictures: "![](https://example.com/kite.png) and ![Red kite](red.png 'in May')",
  "links that Home cannot open":
    "[Tides](tides.md 'of June'), [](notes/wind.md) and [![](map.png)](map.md)",
}))
  it(`shows every word of a text with ${name}`, () => {
    const shown = words(read(text));
    for (const word of words(text))
      assert.ok(shown.includes(word), `${word} is missing in ${read(text)}`);
  });

it("draws nothing of such a text as more than words", () => {
  const page = draw('<img src="x" onerror="fly()"> <script>fly()</script> [go](javascript:fly())');
  assert.doesNotMatch(page, /<(?:img|script|a)\b/);
  assert.match(draw("**You**\n\n- one\n- two"), /<strong>You<\/strong>[^]*<li>one<\/li>/);
});

it("shows a text of endless quotes as it is written", () => {
  const text = `${">".repeat(20_000)} fly`;
  assert.ok(read(text).includes(text));
  assert.ok(draw(text, false).includes("fly"));
});

it("still leaves the marks of a program out of a note", () => {
  assert.doesNotMatch(draw("A kite.\n\n<!-- mark -->", false), /mark/);
});
