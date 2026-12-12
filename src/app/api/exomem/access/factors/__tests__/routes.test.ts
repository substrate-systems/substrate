import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";

// What Home's pages read from the factor routes: the card's envelope, the WebAuthn identifiers for
// the browser's signal calls, and the account-wide "Not now" and recovery acknowledgement. The
// library calls are mocked: the PostgreSQL flows suite proves what they read and store.
process.env.EXOMEM_PUBLIC_BASE_URL = "https://example.test";

const TENANT = "018f2d91-7c42-7000-8000-000000000071";
const HANDLE = Buffer.alloc(32, 0x33).toString("base64url");
const OWNER = { kind: "owner", sessionId: "018f2d91-7c42-7000-8000-000000000072", tenantId: TENANT, userId: "u", reviewer: false };

let userHandle: string | null = HANDLE;
let dismissals = 0;
let acknowledgements = 0;

before(() => {
  mock.module("@/lib/exomem-hosted/sign-in-factor-cookies", {
    namedExports: { resolveFactorActor: async () => OWNER },
  });
  mock.module("@/lib/exomem-hosted/security-card", {
    namedExports: {
      readSecurityCard: async () => ({ card: { session: "owner", highestCodeKeyVersion: 3 }, webauthnUserHandle: userHandle }),
      dismissFactorRecommendation: async () => {
        dismissals += 1;
        return "2026-12-06T12:00:00.000Z";
      },
      acknowledgeRecovery: async () => {
        acknowledgements += 1;
      },
    },
  });
});

after(() => mock.reset());

beforeEach(() => {
  userHandle = HANDLE;
  dismissals = 0;
  acknowledgements = 0;
  process.env.EXOMEM_PASSKEY_RP_ID = "example.test";
});

function request(path: string, method: "GET" | "POST", origin = "https://example.test"): Request {
  return new Request(`https://example.test${path}`, { method, headers: { host: "example.test", origin } });
}

describe("factor routes for Home", () => {
  it("returns the account's tenant ID and the WebAuthn identifiers with the card", async () => {
    const { GET } = await import("../route");
    const answer = await (await GET(request("/api/exomem/access/factors", "GET"))).json();
    assert.equal(answer.tenantId, TENANT);
    assert.deepEqual(answer.webauthn, { rpId: "example.test", userHandle: HANDLE });
    assert.equal(answer.card.highestCodeKeyVersion, 3);
  });

  it("returns no WebAuthn identifiers before the account's first passkey or where passkeys are not offered", async () => {
    const { GET } = await import("../route");
    userHandle = null;
    assert.equal((await (await GET(request("/api/exomem/access/factors", "GET"))).json()).webauthn, null);
    userHandle = HANDLE;
    delete process.env.EXOMEM_PASSKEY_RP_ID;
    assert.equal((await (await GET(request("/api/exomem/access/factors", "GET"))).json()).webauthn, null);
  });

  it("keeps Not now and the recovery acknowledgement, and refuses either from another origin", async () => {
    const dismiss = (await import("../recommendation/dismiss/route")).POST;
    const acknowledge = (await import("../recovery/acknowledge/route")).POST;

    const dismissed = await dismiss(request("/api/exomem/access/factors/recommendation/dismiss", "POST"));
    assert.equal(dismissed.status, 200);
    assert.equal((await dismissed.json()).dismissedAt, "2026-12-06T12:00:00.000Z");
    assert.equal((await acknowledge(request("/api/exomem/access/factors/recovery/acknowledge", "POST"))).status, 200);

    for (const [route, path] of [
      [dismiss, "/api/exomem/access/factors/recommendation/dismiss"],
      [acknowledge, "/api/exomem/access/factors/recovery/acknowledge"],
    ] as const) {
      const refused = await route(request(path, "POST", "https://elsewhere.example"));
      assert.equal(refused.status, 403);
      assert.equal((await refused.json()).error.code, "CSRF_REJECTED");
    }
    assert.deepEqual([dismissals, acknowledgements], [1, 1]);
  });
});
