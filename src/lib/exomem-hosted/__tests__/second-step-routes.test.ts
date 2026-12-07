import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recoveryOpened } from "../second-step-routes";

// The device cookie is signed with the control-plane key.
process.env.EXOMEM_CONTROL_PLANE_KEY ??= Buffer.alloc(32, 7).toString("base64url");

// The recovery answer's cookies: the recovery session's own pair, this browser's device cookie,
// and the owner session cookies cleared, since the recovery revoked every owner session — a stale
// owner cookie left in place would shadow the recovery session for its remaining days.
describe("recoveryOpened", () => {
  it("sets the recovery cookies and clears the owner session cookies", () => {
    const response = recoveryOpened(
      new Request("https://example.test/api/evermatter/access/second-step/recover"),
      "req-1",
      "66666666-6666-4666-8666-666666666666",
      {
        sessionToken: "recovery-token",
        csrfToken: "recovery-csrf",
        expiresAt: new Date(Date.now() + 3_600_000),
      }
    );
    assert.equal(response.status, 200);
    const setCookie = response.headers.getSetCookie().join("\n");
    assert.match(setCookie, /evermatter_recovery_session=recovery-token/);
    assert.match(setCookie, /evermatter_recovery_csrf=recovery-csrf/);
    assert.match(setCookie, /evermatter_session=;[^\n]*Max-Age=0/i);
    assert.match(setCookie, /evermatter_csrf=;[^\n]*Max-Age=0/i);
    assert.match(setCookie, /evermatter_sign_in_pending=;[^\n]*Max-Age=0/i);
  });
});
