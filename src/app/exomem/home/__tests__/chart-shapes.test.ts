import assert from "node:assert/strict";
import { it } from "node:test";
import { barsOf, strokes } from "../chart-shapes";

it("bars are as long as their numbers, on both sides of one zero", () => {
  const long = (values: (number | null)[]) =>
    barsOf(values).bars.map((bar) => Math.round(bar.long));
  assert.deepEqual(long([50, 46, 40, 20]), [100, 92, 80, 40]);
  assert.deepEqual(barsOf([-10, 30, null, 0]), {
    zero: 25,
    bars: [
      { from: 0, long: 25 },
      { from: 25, long: 75 },
      { from: 25, long: 0 },
      { from: 25, long: 0 },
    ],
  });
  assert.deepEqual(barsOf([-4, -2]).bars, [
    { from: 0, long: 100 },
    { from: 50, long: 50 },
  ]);
  assert.equal(barsOf([null]).zero, 0);
});

it("a line draws every number, also one between two steps without any", () => {
  const draw = (values: (number | null)[]) =>
    strokes(
      values,
      (place) => place,
      (value) => value
    );
  assert.deepEqual(draw([1, null, 2, 3, null, null, 4]), {
    line: "M2.0 2.0L3.0 3.0",
    points: "M0.0 1.0h0.01M6.0 4.0h0.01",
  });
  assert.deepEqual(draw([5]), { line: "", points: "M0.0 5.0h0.01" });
});
