import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { ExomemHostedError } from "@/lib/exomem-hosted/errors";

// The device cookie that an invitation sign-in sets is signed with the control-plane key.
process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 7).toString("base64url");
const SESSION_TOKEN = Buffer.alloc(32, 0x21).toString("base64url");
const CSRF_TOKEN = Buffer.alloc(32, 0x22).toString("base64url");
const SENTINEL = "route-email-token-credential-path-query-sentinel";
let cloudInviteError: Error | null = null;
let cloudInvitePaid = false;
let startRequests = 0;
let continuationLookups = 0;
let cloudInviteCalls = 0;
let cloudOAuthAdmissionCalls = 0;
let rateLimitAllowed = true;

before(async () => {
  // The redemption limit is a database bucket; here it answers as each test sets it.
  const actualRateLimit = await import("@/lib/exomem-hosted/rate-limit");
  mock.module("@/lib/exomem-hosted/rate-limit", {
    namedExports: { ...actualRateLimit, takeExomemRateLimit: async () => rateLimitAllowed },
  });
  mock.module("@/lib/exomem-hosted/cloud-admission", {
    namedExports: {
      redeemCloudInviteByDigest: async () => {
        cloudInviteCalls += 1;
        if (cloudInviteError) throw cloudInviteError;
        return {
          userId: "018f2d91-7c42-7000-8000-000000000031",
          tenantId: "018f2d91-7c42-7000-8000-000000000032",
          sessionId: "018f2d91-7c42-7000-8000-000000000033",
          cellId: "aaaaaaaaaaaaaaaa",
          paid: cloudInvitePaid,
          sessionToken: SESSION_TOKEN,
          sessionDigest: Buffer.alloc(32),
          csrfToken: CSRF_TOKEN,
          csrfDigest: Buffer.alloc(32),
          expiresAt: new Date("2026-07-14T00:00:00.000Z"),
        };
      },
      admitFirstCloudOAuthInviteAtomic: async () => {
        cloudOAuthAdmissionCalls += 1;
        return null;
      },
    },
  });
  // The start response reads the browser's and network's waits; no bucket is full here.
  const actualDb = await import("@/lib/exomem-hosted/db");
  mock.module("@/lib/exomem-hosted/db", {
    namedExports: { ...actualDb, executeExomemSql: async () => ({ rows: [{ seconds: 0 }] }) },
  });
  const actualAccess = await import("@/lib/exomem-hosted/access");
  mock.module("@/lib/exomem-hosted/access", {
    namedExports: {
      ...actualAccess,
      requestStart: async () => {
        startRequests += 1;
        return { accepted: true };
      },
    },
  });
  mock.module("@/lib/exomem-hosted/oauth-store", {
    namedExports: {
      createAuthorizationTransaction: async () => null,
      findPendingOAuthAuthorization: async () => {
        continuationLookups += 1;
        return null;
      },
    },
  });
});

after(() => mock.reset());

beforeEach(() => {
  cloudInviteError = null;
  cloudInvitePaid = false;
  startRequests = 0;
  continuationLookups = 0;
  cloudInviteCalls = 0;
  cloudOAuthAdmissionCalls = 0;
  rateLimitAllowed = true;
});

function post(
  path: string,
  body: Record<string, unknown>,
  cookie?: string
): import("next/server").NextRequest {
  return new Request(`https://substratesystems.io${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: "substratesystems.io",
      origin: "https://substratesystems.io",
      "x-forwarded-for": "203.0.113.10",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  }) as unknown as import("next/server").NextRequest;
}

describe("Exomem access routes", () => {
  it("does not admit an anonymous visitor through the retired self-serve route", async () => {
    const { POST } = await import("../request/route");

    const response = await POST();

    assert.equal(response.status, 410);
    assert.equal(startRequests, 0);
  });

  it("redeems an invite into product-specific session and CSRF cookies", async () => {
    const { POST } = await import("../redeem/route");
    const response = await POST(post("/api/exomem/access/redeem", { token: SENTINEL }));
    assert.equal(response.status, 200);
    const cookies = response.headers.getSetCookie().join("\n");
    assert.match(cookies, /evermatter_session=/);
    assert.match(cookies, /evermatter_csrf=/);
    assert.match(cookies, /HttpOnly/);
    assert.match(cookies, /SameSite=lax/i);
    // The browser that redeemed is known to the new account for its sign-in code budget.
    assert.match(cookies, /evermatter_sign_in_device=v1\./);
    const body = await response.text();
    assert.equal(body.includes(SESSION_TOKEN), false);
    assert.equal(body.includes(CSRF_TOKEN), false);
    assert.equal(body.includes(SENTINEL), false);
  });

  it("redeems a plain invite through the invite redemption without an OAuth admission", async () => {
    const { POST } = await import("../redeem/route");
    const response = await POST(post("/api/exomem/access/redeem", { token: SENTINEL }));
    assert.equal(response.status, 200);
    assert.equal(cloudInviteCalls, 1);
    assert.equal(cloudOAuthAdmissionCalls, 0);
  });

  it("answers a network over its redemption limit with 429, before looking up the invite", async () => {
    rateLimitAllowed = false;
    const { POST } = await import("../redeem/route");
    const response = await POST(post("/api/exomem/access/redeem", { token: SENTINEL }));
    assert.equal(response.status, 429);
    assert.equal(cloudInviteCalls, 0);
  });

  it("rejects attempts to replace an invite's bound email", async () => {
    const { POST } = await import("../redeem/route");
    const response = await POST(
      post("/api/exomem/access/redeem", {
        token: SENTINEL,
        email: "override@example.com",
      })
    );
    assert.equal(response.status, 400);
    assert.equal(cloudInviteCalls, 0);
  });

  it("rejects an incomplete OAuth continuation before looking it up", async () => {
    const { POST } = await import("../redeem/route");
    const response = await POST(
      post(
        "/api/exomem/access/redeem",
        { token: SENTINEL },
        `exomem_oauth_tx=${Buffer.alloc(32, 0x24).toString("base64url")}`
      )
    );
    assert.equal(response.status, 400);
    assert.equal(cloudInviteCalls, 0);
    assert.equal(continuationLookups, 0);
  });

  it("rejects login CSRF, form-compatible content, and padded redemption bodies", async () => {
    const { POST: redeemInviteRoute } = await import("../redeem/route");
    const attacks = [
      new Request("https://substratesystems.io/api/exomem/access/redeem", {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          host: "substratesystems.io",
          origin: "https://attacker.example",
        },
        body: JSON.stringify({ token: SENTINEL, padding: "form-compatible" }),
      }),
      new Request("https://substratesystems.io/api/exomem/access/redeem", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "substratesystems.io",
          origin: "https://attacker.example",
        },
        body: JSON.stringify({ token: SENTINEL }),
      }),
      new Request("https://substratesystems.io/api/exomem/access/redeem", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "substratesystems.io",
          origin: "https://substratesystems.io",
        },
        body: JSON.stringify({ token: SENTINEL, padding: true }),
      }),
    ] as unknown as import("next/server").NextRequest[];

    for (const request of attacks) {
      const response = await redeemInviteRoute(request);
      assert.equal(response.status, request === attacks[2] ? 400 : 403);
      assert.equal(response.headers.getSetCookie().length, 0);
    }
    assert.equal(cloudInviteCalls, 0);
  });

  it("refuses a sign-in request on the earlier path without a Turnstile token", async () => {
    const previous = process.env.EXOMEM_TURNSTILE_SECRET_KEY;
    // Cloudflare's documented always-pass test secret: only the missing token
    // can fail this request.
    process.env.EXOMEM_TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";
    try {
      const { POST } = await import("../magic-link/route");
      const response = await POST(
        post("/api/exomem/access/magic-link", { email: "known@example.com" })
      );
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { success: false, error: "challenge_failed" });
      assert.equal(response.headers.getSetCookie().length, 0);
      assert.equal(startRequests, 0);
    } finally {
      if (previous === undefined) delete process.env.EXOMEM_TURNSTILE_SECRET_KEY;
      else process.env.EXOMEM_TURNSTILE_SECRET_KEY = previous;
    }
  });

  describe("the sign-in proof's exemption from the bot check", () => {
    const PROOF_SECRET = "invented-proof-secret-of-some-length";
    const TEST_ADDRESS = "proof-inbox@example.com";
    const saved: Record<string, string | undefined> = {};
    const names = [
      "EXOMEM_TURNSTILE_SECRET_KEY",
      "EXOMEM_SIGN_IN_PROOF_ADDRESSES",
      "EXOMEM_SIGN_IN_PROOF_SECRET",
    ];

    beforeEach(() => {
      for (const name of names) saved[name] = process.env[name];
      // Cloudflare's always-pass test secret: a request without a token fails before any call.
      process.env.EXOMEM_TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";
      process.env.EXOMEM_SIGN_IN_PROOF_ADDRESSES = `other-proof@example.com, ${TEST_ADDRESS}`;
      process.env.EXOMEM_SIGN_IN_PROOF_SECRET = PROOF_SECRET;
    });

    after(() => {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    });

    function startWithoutToken(email: string, proofSecret: string | null) {
      const request = post("/api/exomem/access/start", { email });
      if (proofSecret !== null) request.headers.set("x-evermatter-sign-in-proof", proofSecret);
      return request;
    }

    it("lets a configured test address with the secret start without a Turnstile token", async () => {
      const { POST } = await import("../start/route");
      const response = await POST(startWithoutToken(" Proof-Inbox@Example.com", PROOF_SECRET));
      assert.equal(response.status, 202);
      assert.equal(startRequests, 1);
    });

    for (const [name, email, secret, configure] of [
      ["another address, right secret", "known@example.com", PROOF_SECRET, () => {}],
      ["the test address, wrong secret", TEST_ADDRESS, `${PROOF_SECRET}x`, () => {}],
      ["the test address, no secret", TEST_ADDRESS, null, () => {}],
      [
        "the test address, secret not configured",
        TEST_ADDRESS,
        PROOF_SECRET,
        () => delete process.env.EXOMEM_SIGN_IN_PROOF_SECRET,
      ],
      [
        "the test address, addresses not configured",
        TEST_ADDRESS,
        PROOF_SECRET,
        () => delete process.env.EXOMEM_SIGN_IN_PROOF_ADDRESSES,
      ],
    ] as const) {
      it(`keeps the bot check for ${name}`, async () => {
        configure();
        const { POST } = await import("../start/route");
        const response = await POST(startWithoutToken(email, secret));
        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), { success: false, error: "challenge_failed" });
        assert.equal(startRequests, 0);
      });
    }
  });

  it("sends a paid web redemption on to the setup journey", async () => {
    cloudInvitePaid = true;
    const { POST } = await import("../redeem/route");
    const response = await POST(post("/api/exomem/access/redeem", { token: SENTINEL }));
    assert.equal(response.status, 200);
    const body = (await response.json()) as { destination: string };
    assert.equal(body.destination, "/exomem/setup");
  });

  it("maps consumed and expired token replays to the same stable failure", async () => {
    cloudInviteError = new ExomemHostedError({
      code: "ACCESS_TOKEN_INVALID",
      status: 401,
      message: "the access link is invalid or unavailable",
    });
    const { POST } = await import("../redeem/route");
    const response = await POST(post("/api/exomem/access/redeem", { token: SENTINEL }));
    assert.equal(response.status, 401);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "ACCESS_TOKEN_INVALID");
    assert.equal(JSON.stringify(body).includes(SENTINEL), false);
  });
});
