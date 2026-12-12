import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";

// The absent salt is cached as a promise; a failed read must not be cached, or the next
// call would re-throw the same rejection forever.
describe("the absent-salt read", () => {
  let saltReads = 0;
  before(async () => {
    process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 9).toString("base64url");
    const db = await import("@/lib/exomem-hosted/db");
    mock.module("@/lib/exomem-hosted/db", {
      namedExports: {
        ...db,
        executeExomemSql: (query: unknown) => {
          const text = Array.isArray(query) ? (query as readonly string[]).join(" ") : String(query);
          if (text.includes("exomem_sign_in_reset_absent_salt")) {
            saltReads += 1;
            if (saltReads === 1) return Promise.reject(new Error("database unavailable"));
            return Promise.resolve({ rows: [{ salt: Buffer.alloc(32, 7) }] });
          }
          return Promise.resolve({ rows: [] });
        },
      },
    });
  });
  after(() => mock.reset());

  it("retries after a rejection instead of caching it", async () => {
    const { resetCancelCodeChallenge } = await import("../sign-in-reset");
    await assert.rejects(resetCancelCodeChallenge("ghost@example.test"), /database unavailable/);
    const answer = await resetCancelCodeChallenge("ghost@example.test");
    assert.equal(saltReads, 2);
    assert.match(answer.tenantId, /^[0-9a-f-]{36}$/);
  });
});
