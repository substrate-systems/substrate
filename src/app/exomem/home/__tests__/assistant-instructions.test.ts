import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { INVOLVEMENT_LEVELS } from "@/components/exomem/involvement-levels";
import { ASSISTANTS, fieldsFor, pasteParts } from "../assistant-instructions";

// Home hands each assistant its instructions in the fields that assistant has. A paste
// longer than its field is cut by the assistant, silently, and the cut is the end of
// the level block: the capture rules.

describe("each assistant gets every part, in fields it can hold", () => {
  for (const assistant of ASSISTANTS) {
    for (const { key } of INVOLVEMENT_LEVELS) {
      it(`${assistant.name} at ${key}`, () => {
        const fields = fieldsFor(assistant, key);
        assert.equal(
          fields.join("\n\n"),
          pasteParts(key).join("\n\n"),
          "a part was lost or reordered"
        );
        if (assistant.field_limit) {
          for (const field of fields)
            assert.ok(field.length <= assistant.field_limit, `${field.length} characters`);
        }
      });
    }
  }
});
