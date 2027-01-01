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
    '\uFEFFmaker,price,sizes\r\n"\'=cmd(""x"")",-4.5,1; 2\r\n' +
      '"Ada, ""the first""\nkite",,"{""wide"":3}"\r\n\'@home,0,\r\n'
  );
});

it("a file for a program keeps the values as they are", () => {
  // What the memory server adds beside the declared fields is not in the file.
  const held = row({ maker: "=1", sizes: [1], changed: "2026-01-02T10:00:00Z" });
  const fields = [field("maker"), field("sizes"), field("price")];
  assert.deepEqual(JSON.parse(jsonOf(fields, [held])), [{ maker: "=1", sizes: [1] }]);
  assert.equal(fileName('Kites: "2026"/old', "csv"), "Kites 2026 old.csv");
  assert.equal(fileName("///", "json"), "Collection.json");
});
