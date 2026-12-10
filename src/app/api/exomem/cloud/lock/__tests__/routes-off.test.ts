import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { POST as challengePost } from "../challenge/route";
import { POST as ceremonyKeyPost } from "../ceremony-key/route";
import { POST as statementPost } from "../statement/route";
import { GET as lockGet } from "../route";
import { POST as enablePost } from "../enable/route";
import { POST as wrapsPost } from "../wraps/route";
import { POST as wrapRemovePost } from "../wraps/remove/route";
import { POST as passkeyOptionsPost } from "../unlock/passkey/options/route";
import { POST as passkeyPost } from "../unlock/passkey/route";
import { POST as passwordChallengePost } from "../unlock/password/challenge/route";
import { POST as passwordPost } from "../unlock/password/route";
import { POST as codePost } from "../unlock/code/route";
import { POST as noticeDismissPost } from "../notices/dismiss/route";
import { POST as waitPost } from "../wait/route";
import { POST as waitCancelPost } from "../wait/cancel/route";

// The dark-launch contract: with EXOMEM_TENANT_LOCK unset even a same-origin POST gets the
// absent-route answer, before session resolution or a database read.
describe("tenant lock routes with the switch off", () => {
  for (const [name, post] of [
    ["status", lockGet],
    ["challenge", challengePost],
    ["ceremony-key", ceremonyKeyPost],
    ["statement", statementPost],
    ["enable", enablePost],
    ["wraps", wrapsPost],
    ["wrap removal", wrapRemovePost],
    ["passkey unlock options", passkeyOptionsPost],
    ["passkey unlock", passkeyPost],
    ["password challenge", passwordChallengePost],
    ["password unlock", passwordPost],
    ["code unlock", codePost],
    ["notice dismissal", noticeDismissPost],
    ["wait start", waitPost],
    ["wait cancel", waitCancelPost],
  ] as const) {
    it(`answers ${name} as absent`, async () => {
      delete process.env.EXOMEM_TENANT_LOCK;
      const response = await post(
        new Request("https://app.example.test/api/exomem/cloud/lock/x", {
          method: name === "status" ? "GET" : "POST",
          headers: {
            origin: "https://app.example.test",
            host: "app.example.test",
            "content-type": "application/json",
          },
          ...(name === "status" ? {} : { body: "{}" }),
        })
      );
      assert.equal(response.status, 404);
      assert.equal((await response.json()).error.code, "NOT_FOUND");
    });
  }
});
