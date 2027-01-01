import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { INVOLVEMENT_LEVELS } from "@/components/exomem/involvement-levels";
import { INSTRUCTION_BLOCKS } from "../instruction-blocks.generated";
import { extractBlocks } from "../../../../../scripts/sync-exomem-instruction-blocks.mjs";

// The blocks are generated from the exomem repo's docs/prominence.md by
// scripts/sync-exomem-instruction-blocks.mjs. Home and the journey copy them into
// people's assistants, so a wrong mapping pastes the wrong behaviour.

describe("each level hands over its own block from the Exomem doc", () => {
  it("gives every level a distinct, non-empty block", () => {
    // A level that maps to nothing, or two levels that collapse to the same block,
    // would paste the wrong behaviour into someone's assistant.
    const blocks = INVOLVEMENT_LEVELS.map((level) => level.block);
    for (const [index, text] of blocks.entries()) {
      assert.ok(text.trim().length > 0, `${INVOLVEMENT_LEVELS[index]?.key} has no block`);
    }
    assert.equal(new Set(blocks).size, INVOLVEMENT_LEVELS.length, "levels must not collapse");
  });

  it("does not hand a level the block of another", () => {
    // The generator maps doc headings to levels by their first word. The light,
    // balanced and maximal blocks each open with their own level name, so a swapped
    // heading shows here. The off block carries no such line.
    for (const level of INVOLVEMENT_LEVELS.filter((option) => option.key !== "off")) {
      assert.ok(
        level.block.includes(`Evermatter prominence: ${level.key.toUpperCase()}.`),
        `${level.key} returns another level's block`
      );
    }
  });

  it("covers exactly the levels the generated blocks define", () => {
    // The sync script keeps its own list of levels; the switch reads this one. A
    // level added to one list cannot end up unselectable or without a block.
    assert.deepEqual(
      Object.keys(INSTRUCTION_BLOCKS).sort(),
      INVOLVEMENT_LEVELS.map((level) => level.key).sort()
    );
  });
});

describe("the sync refuses a fenced block it does not map", () => {
  // On 13 Dec 2026 the doc gained two fenced instructions that the script skipped,
  // and the weekly drift check stayed green. An unmapped block must fail instead.
  const fence = (text: string) => "```\n" + text + "\n```\n";
  const doc = (extra: string, lead = "") =>
    [
      "## Copy-paste blocks\n",
      lead,
      "### The skills instruction — paste it first\n",
      fence("skills"),
      "### The learning instruction — paste it after\n",
      fence("learning"),
      ...["Maximal", "Balanced", "Light", "Off"].map((level) => `### ${level}\n\n${fence(level)}`),
      extra,
      "## Tuning without changing level\n",
    ].join("\n");

  it("reads every block the section holds", () => {
    const blocks = extractBlocks(doc(""));
    assert.deepEqual(Object.keys(blocks).sort(), [
      "balanced",
      "learning",
      "light",
      "maximal",
      "off",
      "skills",
    ]);
  });

  it("fails on a new fenced block instead of skipping it", () => {
    assert.throws(
      () => extractBlocks(doc("### The planning instruction\n\n" + fence("plan"))),
      /does not sync/
    );
  });

  it("fails on a fenced block anywhere else in the section", () => {
    const cases = {
      "before the first heading": doc("", fence("loose")),
      // The section ends with "### Off" and its block, so this lands under that heading.
      "a second block under a mapped heading": doc(fence("again")),
      "under a lower heading": doc("#### An example\n\n" + fence("example")),
    };
    for (const [name, markdown] of Object.entries(cases)) {
      assert.throws(() => extractBlocks(markdown), /does not sync|more than one/, name);
    }
  });
});
