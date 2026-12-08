import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { POST as challengePost } from "../challenge/route";
import { POST as ceremonyKeyPost } from "../ceremony-key/route";
import { POST as statementPost } from "../statement/route";

// The dark-launch contract: with EXOMEM_TENANT_LOCK unset even a same-origin POST gets the
// absent-route answer, before session resolution or a database read.
describe("tenant lock routes with the switch off", () => {
  for (const [name, post] of [
    ["challenge", challengePost],
    ["ceremony-key", ceremonyKeyPost],
    ["statement", statementPost],
  ] as const) {
    it(`answers ${name} as absent`, async () => {
      delete process.env.EXOMEM_TENANT_LOCK;
      const response = await post(new Request("https://app.example.test/api/exomem/cloud/lock/x", {
        method: "POST",
        headers: { origin: "https://app.example.test", host: "app.example.test", "content-type": "application/json" },
        body: "{}",
      }));
      assert.equal(response.status, 404);
      assert.equal((await response.json()).error.code, "NOT_FOUND");
    });
  }
});
