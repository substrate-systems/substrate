import assert from "node:assert/strict";
import { it } from "node:test";
import { csvOf, fileName, jsonOf } from "../collection-file";
import type { Field } from "../collection-view";

const field = (name: string): Field => ({
  name,
  type: "string",
  unit: null,
  description: null,
  values: null,
});
const row = (values: Record<string, unknown>) => ({ id: null, page: null, values });

it("a file for a spreadsheet keeps every value and runs none of them", () => {
  const text = csvOf(
    [field("maker"), field("price"), field("sizes")],
    [
      row({ maker: '=cmd("x")', price: -4.5, sizes: [1, 2] }),
      row({ maker: 'Ada, "the first"\nkite', price: null, sizes: { wide: 3 } }),
      row({ maker: "@home", price: 0 }),
    ]
  );
  assert.equal(
    text,
    '\uFEFF"maker","price","sizes"\r\n"\'=cmd(""x"")","-4.5","1; 2"\r\n' +
      '"Ada, ""the first""\nkite",,"{""wide"":3}"\r\n"\'@home","0",\r\n'
  );
});

/** The cells of a file as a spreadsheet cuts them: a quotation mark counts only at the start. */
function cells(text: string, separator: string): string[] {
  const all: string[] = [];
  let cell = "";
  let inside = false;
  let quoted = false;
  for (let at = 0; at < text.length; at += 1) {
    const sign = text[at];
    if (inside && sign === '"' && text[at + 1] === '"') {
      cell += sign;
      at += 1;
    } else if (inside && sign === '"') inside = false;
    else if (!inside && sign === '"' && cell === "" && !quoted) inside = quoted = true;
    else if (!inside && (sign === separator || sign === "\r" || sign === "\n")) {
      all.push(cell);
      cell = "";
      quoted = false;
    } else cell += sign;
  }
  return [...all, cell];
}

// Catches a text that was saved from a mail or a page and runs in the spreadsheet of a country
// where ";" stands between the cells.
it("no text begins a formula, whether the file is cut at a comma, a semicolon or a tab", () => {
  const signs = ["=", "+", "-", "@", "\uFF1D", "\uFF0B", "\uFF0D", "\uFF20"];
  const before = [
    "",
    " ",
    "x;",
    "x; ",
    'x;"',
    'x"; "',
    "x\t",
    "x\n",
    "x\r\n ",
    "\n",
    "x\u2028",
    ";;",
  ];
  const rows = signs.flatMap((sign) =>
    before.flatMap((start) => [
      row({ a: `${start}${sign}1+1`, b: "1+1" }),
      row({ a: "Kite", b: `${start}${sign}1+1` }),
      row({ a: ["Kite", `${sign}1+1`], b: `,${start}${sign}1+1` }),
    ])
  );
  const text = csvOf([field("a"), field("b")], rows).slice(1);
  for (const separator of [",", ";", "\t"])
    assert.deepEqual(
      cells(text, separator).filter((cell) => /^[\s"]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/u.test(cell)),
      [],
      JSON.stringify(separator)
    );
  // A sign inside a word stays, and a long run of spaces takes no time.
  const plain = csvOf([field("a")], [row({ a: "a-b = c" }), row({ a: "\n".repeat(200_000) })]);
  assert.match(plain, /"a-b = c"/);
});

it("a file for a program keeps the values as they are", () => {
  // What the memory server adds beside the declared fields is not in the file.
  const held = row({ maker: "=1", sizes: [1], changed: "2026-01-02T10:00:00Z" });
  const fields = [field("maker"), field("sizes"), field("price")];
  assert.deepEqual(JSON.parse(jsonOf(fields, [held])), [{ maker: "=1", sizes: [1] }]);
  assert.equal(fileName('Kites: "2026"/old', "csv"), "Kites 2026 old.csv");
  assert.equal(fileName("///", "json"), "Collection.json");
});

it("a field named like a part of every object is empty where a row lacks it", () => {
  const fields = [field("constructor"), field("toString")];
  const rows = [row({ constructor: "Ada" }), row({})];
  assert.equal(csvOf(fields, rows), '\uFEFF"constructor","toString"\r\n"Ada",\r\n,\r\n');
  assert.deepEqual(JSON.parse(jsonOf(fields, rows)), [{ constructor: "Ada" }, {}] as unknown[]);
});
