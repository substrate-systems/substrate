import assert from "node:assert/strict";
import { it } from "node:test";
import { gripOn, LAST_LEVEL, levelAt, levelStep, MARK } from "../level-slider";

// The mark follows the finger, so an error here shows as a mark that jumps or misses its level.
for (const edgeToEdge of [true, false]) {
  const step = levelStep(300, edgeToEdge);
  const markAt = (level: number) => level * step + MARK / 2;

  it(`a tap on a level picks it, ${edgeToEdge ? "edge to edge" : "in columns"}`, () => {
    for (let level = 0; level <= LAST_LEVEL; level++)
      assert.equal(Math.round(levelAt(markAt(level), step)), level);
    assert.equal(levelAt(-40, step), 0);
    assert.equal(levelAt(400, step), LAST_LEVEL);
  });

  it(`a mark that is taken off its middle does not jump, ${edgeToEdge ? "edge to edge" : "in columns"}`, () => {
    const finger = markAt(2) + 8;
    const grip = gripOn(finger, step, 2);
    assert.ok(Math.abs(levelAt(finger, step, grip) - 2) < 1e-9);
    assert.ok(Math.abs(levelAt(finger - step, step, grip) - 1) < 1e-9);
  });
}
