import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { INVOLVEMENT_LEVELS } from "@/components/exomem/involvement-levels";
import data from "../assistant-instructions.json";
import { ASSISTANTS, pasteFor, pasteParts } from "../assistant-instructions";
import { INSTRUCTION_BLOCKS } from "../instruction-blocks.generated";

// Home hands each assistant one text for the one field that it has. A paste longer than its
// field is cut by the assistant, silently, and the cut is the end of the level block: the
// capture rules.

describe("each assistant gets one text that its field holds, and no part is lost", () => {
  for (const assistant of ASSISTANTS) {
    for (const { key } of INVOLVEMENT_LEVELS) {
      it(`${assistant.name} at ${key}`, () => {
        const { text, more, leftOut } = pasteFor(assistant, key);
        assert.ok(text.endsWith(INSTRUCTION_BLOCKS[key]), "the whole level block is in the text");
        assert.deepEqual(
          [more, text].filter(Boolean).join("\n\n"),
          pasteParts(key).join("\n\n"),
          "a part was lost or reordered"
        );
        assert.ok(text.length <= (assistant.field_limit ?? Infinity), `${text.length} characters`);
        assert.equal(leftOut.length > 0, more !== null, "a person reads what the text leaves out");
        if (more) {
          assert.ok(assistant.shorterField, "a person can see which plans have no room for it");
          assert.ok(assistant.longerField, "a person can see where the rest fits");
          assert.ok(`${text}\n\n${more}`.length <= assistant.longerField.limit);
        }
      });
    }
  }
});

it("Home names ChatGPT's field for as long as the copied file names the one before it", () => {
  const copied = data.assistants.find((assistant) => assistant.id === "chatgpt");
  assert.deepEqual(
    [copied?.where, copied?.field_limit],
    [
      ["Settings", "Personalization", "Custom instructions", "Anything else ChatGPT should know?"],
      1500,
    ],
    "the copied file has another place or limit for ChatGPT: compare it with CHATGPT, and remove " +
      "from CHATGPT what the file now has"
  );
});
