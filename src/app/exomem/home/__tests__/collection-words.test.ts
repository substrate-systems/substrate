import assert from "node:assert/strict";
import { it } from "node:test";
import { spanAfter, spanAt, spanBefore, stepOf, within } from "../collection-view";
import {
  averageWord,
  filterWord,
  measureWord,
  stepWord,
  valueWord,
  valueWords,
} from "../collection-words";

it("says a value as a person reads it, and shows as written what does not fit its field", () => {
  const at = (value: unknown, type: string, unit: string | null = null) =>
    valueWord(value, { type, unit }, { short: true, timeZone: "Europe/Tallinn" });
  assert.equal(at("2026-07-05", "date"), "5 Jul 2026");
  assert.equal(at("soon", "date"), "soon");
  // UTC names no place, so it moves to the reader's clock; a written zone keeps its own day.
  assert.equal(at("2026-07-05T22:30:00Z", "datetime"), "6 Jul 2026, 01:30");
  assert.equal(at("2026-07-05T22:30:00+00:00", "datetime"), "6 Jul 2026, 01:30");
  assert.equal(at("2026-07-05T22:30:00-05:00", "datetime"), "5 Jul 2026, 22:30");
  assert.equal(
    valueWord("2026-07-05T22:30:00-05:00", { type: "datetime", unit: null }),
    "5 July 2026, 22:30 (UTC-05:00)"
  );
  assert.equal(at("2026-07-05T22:30:00", "datetime"), "5 Jul 2026, 22:30");
  assert.equal(at(1234.5, "number", "g"), "1,234.5 g");
  assert.equal(at(2019, "integer"), "2019");
  assert.equal(at(["red", "blue"], "array"), "red, blue");
  assert.equal(at([{ a: 1 }, { a: 2 }], "array"), "2 parts");
  assert.equal(at("in_use", "enum"), "In use");
  // Two words of a field never read as one, and a number is the one that was saved.
  for (const word of ["O-", "A-", "3-5", "3_5", "mm", "M", "iPhone", "5 mg"])
    assert.equal(at(word, "enum"), word);
  assert.equal(at("täidetud_osaliselt", "enum"), "Täidetud osaliselt");
  assert.deepEqual(valueWords(["hall", "Hall", "in_use"], { type: "enum", unit: null }), [
    "hall",
    "Hall",
    "In use",
  ]);
  assert.deepEqual(valueWords(["empty", null], { type: "enum", unit: null }), ["empty", "Empty"]);
  assert.deepEqual(valueWords(["Empty", ""], { type: "enum", unit: null }), ["Empty", "No value"]);
  assert.equal(at(0.125, "number", "mg"), "0.125 mg");
  assert.equal(at(0.004, "number"), "0.004");
  assert.equal(at(0.1 + 0.2, "number"), "0.3");
  assert.equal(averageWord(10 / 3), "3.33");
  assert.equal(averageWord(0.0123456), "0.0123");
  assert.equal(at("2026-02-30", "date"), "2026-02-30");
  assert.equal(at("[[Entities/People/Ada Example]]", "link"), "Ada Example");
  assert.equal(at(false, "boolean"), "No");
  assert.equal(at(null, "date"), "");
});

it("names filters, sums and steps in plain words", () => {
  assert.equal(filterWord({ field: "flown_on", op: "missing" }), "Flown on is empty");
  assert.equal(filterWord({ field: "maker", op: "icontains", value: "ada" }), "Maker has “ada”");
  assert.equal(measureWord({ op: "avg", field: "wing_span" }), "Average wing span");
  assert.equal(stepWord("2026-07-01", "month"), "Jul 2026");
  assert.equal(stepWord("2026-07-06", "week"), "6 Jul 2026");
});

it("a whole step is known again, moved, and cut to the chosen days", () => {
  const week = spanAt("2026-10-14", "week");
  assert.deepEqual(week, { from: "2026-10-12", to: "2026-10-18" });
  assert.equal(stepOf(week), "week");
  assert.equal(stepOf({ from: "2026-02-01", to: "2026-02-28" }), "month");
  assert.equal(stepOf({ from: "2026-02-01", to: "2026-02-27" }), null);
  assert.equal(stepOf({ from: "2026-02-01" }), null);
  assert.deepEqual(spanBefore(spanAt("2026-01-09", "month"), "month"), {
    from: "2025-12-01",
    to: "2025-12-31",
  });
  assert.deepEqual(spanAfter(spanAt("2026-01-09", "year"), "year"), {
    from: "2027-01-01",
    to: "2027-12-31",
  });
  assert.deepEqual(within(week, { from: "2026-10-15" }), { from: "2026-10-15", to: "2026-10-18" });
});
