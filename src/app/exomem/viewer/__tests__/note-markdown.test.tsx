import assert from "node:assert/strict";
import { it } from "node:test";
import { renderToString } from "react-dom/server";
import { describeNote, NoteMarkdown } from "../note-markdown";

const draw = (body: string, everyWord = true) =>
  renderToString(
    <NoteMarkdown body={body} title="Kites" everyWord={everyWord} onRead={() => {}} />
  );
/** What a person reads: the page without its tags. */
const read = (body: string, everyWord = true) =>
  draw(body, everyWord)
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

// Catches a year or the number of an answer that the page had counted by itself.
it("keeps the numbers, the sums and the lines of such a text", () => {
  const numbers = (body: string) =>
    [...draw(body).matchAll(/<li value="(\d+)"/g)].map(([, n]) => n);
  assert.deepEqual(numbers("1999. We moved\n2004. It burned\n2011. We sold"), [
    "1999",
    "2004",
    "2011",
  ]);
  assert.deepEqual(numbers("2004. June\n2004. July"), ["2004", "2004"]);
  assert.deepEqual(numbers("> 2) yes\n>\n> 4) no"), ["2", "4"]);
  assert.deepEqual(numbers("1. flour\n1. milk"), [], "the page counts these");
  assert.match(read("Is 12*3 more than 5*7?"), /Is 12\*3 more than 5\*7\?/);
  for (const text of [
    "Bake 20~25 min, then rest 5~8 min.",
    "Is 2**10 more than 10**3?",
    "x**2 + y**2",
    "3~~5 or 7~~9",
  ])
    assert.ok(read(text).includes(text), text);
  assert.match(draw("~~old~~ and **重点**文字"), /<del>old<\/del> and <strong>重点<\/strong>文字/);
  for (const text of ["so *very* light", "*very*", "**so** (*very*)"])
    assert.match(draw(text), /<em>very<\/em>/);
  assert.match(
    draw("flour\nmilk\n- one\n  more"),
    /flour<br\/>\s*(<!-- -->)?milk[^]*one<br\/>\s*(<!-- -->)?more/
  );
});

it("says that a picture or an address is there when it cannot be shown", () => {
  assert.match(read("a ![](data:image/png;base64,AAAA) b"), /a\s+\(picture\)\s+b/);
  assert.match(
    read("[read](https://a.example:99999999/more)"),
    /read\s+\(https:\/\/a\.example:99999999\/more\)/
  );
});

it("shows a text as it is written where drawing it would end the page", () => {
  const quotes = `${">".repeat(3_000)} fly`;
  const wide = `|a|\n|-|\n|${"|".repeat(2_000)}\n${"|b\n".repeat(2_000)}`;
  for (const text of [quotes, wide]) {
    assert.ok(read(text).includes(text));
    assert.ok(draw(text).length < text.length * 5);
  }
  assert.ok(draw(quotes, false).includes("fly"));
  const table = (rows: number) => `|a|b|\n|-|-|\n${"|1|2|\n".repeat(rows)}`;
  assert.match(draw(table(200), false), /<table/);
  assert.ok(read(table(6_000), false).includes("|1|2|\n|1|2|"));
});

it("still leaves the marks of a program out of a note", () => {
  assert.doesNotMatch(draw("A kite.\n\n<!-- mark -->", false), /mark/);
});

// Catches a page that an assistant wrote and that showed its labels, tags and anchors as they are.
it("shows an assistant's notation as a person reads it", () => {
  const plain = (body: string) => read(body, false).replace(/\s+/g, " ").trim();
  assert.equal(
    plain(
      "- [constraint] Keep the line **short** #kites #north-beach ^short-line\n" +
        "- [constraint, rule] Never near [[People/Ada Example|Ada]] #kites (said in June) ^ada\n" +
        "- [open_question] Which tail does [[Kites/Red kite.md]] need?"
    ),
    "Constraint Keep the line short Constraint, rule Never near Ada (said in June) " +
      "Open question Which tail does Red kite need?"
  );
  const page = draw("- [fact] One\n- [fact] Two\n- [risk] Three", false);
  assert.equal(page.match(/<b data-again/g)?.length, 1, "a repeated label is only read aloud");
  assert.equal(plain("## Decision ^fly-early\n\nFly early."), "Decision Fly early.");
  assert.equal(
    plain("- derived_from [[Notes/Wind]]\n- supports [[Tides]]"),
    "Derived from Wind Supports Tides"
  );
});

it("leaves a person's own signs alone", () => {
  const plain = (body: string) => read(body, false).replace(/\s+/g, " ").trim();
  for (const text of [
    "We won #1 and wrote it under #kites",
    "Write `[[Kite]]` and `#kites ^one`",
    "See [the tides](https://example.com) at ten",
  ])
    assert.equal(plain(text), text.replace(/`|\(http[^)]*\)|\[(?=the)|(?<=tides)\]/g, ""));
  assert.match(plain("- [x] Buy string #shop"), /Buy string #shop$/);
  assert.match(plain("- [Tides](https://example.com) at ten"), /^Tides at ten$/);
  assert.equal(plain("- Track #1\n- Song #2"), "Track #1 Song #2");
  // A label or a name that a person wrote keeps every word.
  assert.equal(
    plain("- [Mon, Wed, Fri] water the tomatoes\n- [Mon, Tue] rest"),
    "Mon, Wed, Fri water the tomatoes Mon, Tue rest"
  );
  assert.equal(
    plain("- [area] 20 m ^2\n- [pH] 7\n- [T-shirt] red"),
    "Area 20 m ^2 pH 7 T-shirt red"
  );
  assert.equal(plain("## Bake at 200 ^C"), "Bake at 200 ^C");
  assert.equal(
    plain("[[Track #1]], [[C# in depth]], [[C#/Basics]], [[C#]] and [[Notes/Wax.md#Drying]]"),
    "Track #1, C# in depth, Basics, C# and Wax"
  );
});

it("reads a page of nothing but such signs quickly", () => {
  const start = performance.now();
  for (const sign of ["[[a", " #a", " ^a", "[", " (", " "])
    draw(`- [fact] ${sign.repeat(100_000)} x`, false);
  draw(`[[a${"#".repeat(160_000)}\u2028b]]`, false);
  for (const sign of ["- ", "> ", "1. ", "-\t> "]) draw(`kite\n${sign.repeat(20_000)}fly`, false);
  assert.ok(performance.now() - start < 20_000);
});

// Catches a page that lost its look to a long line across it, as some editors draw one.
it("draws a page with a long rule", () => {
  for (const rule of ["- ".repeat(300), "* ".repeat(300).trim()])
    assert.match(draw(`**Kites**\n\n${rule}\n\nfly`), /<strong>Kites<\/strong>[^]*<hr/);
});

// Catches a page whose one line ended the viewer, which has to name the page before it draws it.
it("names a page that is too deep to draw without an error", () => {
  const deep = `${">".repeat(20_000)} fly`;
  assert.deepEqual(describeNote(deep), { heading: null, summary: null });
  assert.match(read(deep, false), /fly/);
  assert.deepEqual(describeNote("# Kites\n\nNear [[Places/Pier]]."), {
    heading: "Kites",
    summary: "Near Pier.",
  });
});
