import assert from "node:assert/strict";
import test from "node:test";
import { buildFieldLayout } from "../flow-field-layout";

test("a laptop's web keeps the design's 96 notes, however high the window is", () => {
  for (const height of [640, 722, 1067])
    assert.equal(buildFieldLayout(1280, height, false, 1.125).nodes.length, 96);
});

test("a wide window gets more notes, up to every edge and clear of the column", () => {
  const [width, height] = [2133, 1067];
  const { nodes, edges } = buildFieldLayout(width, height, false, 1.2);
  // As close together as in a 1440 x 900 window, and never more than the points that fly to them.
  assert.ok(nodes.length > 240 && nodes.length <= 320, `${nodes.length} notes`);
  assert.ok(nodes.some((note) => note.y < 40 && note.x > 400 && note.x < width - 400));
  assert.ok(nodes.some((note) => note.y > height - 40));
  assert.ok(nodes.some((note) => note.x < 40));
  assert.ok(nodes.some((note) => note.x > width - 40));
  const inColumn = nodes.filter(
    (note) => Math.abs(note.x - width / 2) < 285 && note.y > 105 && note.y < height - 95
  );
  assert.deepEqual(inColumn, []);
  assert.ok(edges.length > nodes.length);
});
