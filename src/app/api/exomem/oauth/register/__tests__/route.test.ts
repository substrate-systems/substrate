import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";

const RULE = { scope: "test-register", limit: 500, windowSeconds: 600 };

let withinLimit = true;
let laneEnabled = true;
let resetSeconds: number | Error = 337;
let registered: {
  clientId: string;
  clientName: string | null;
  redirectUris: string[];
  issuedAt: Date;
} | null;
let registerCalls = 0;

before(() => {
  mock.module("@/lib/exomem-hosted/rate-limit", {
    namedExports: {
      takeExomemRateLimit: async () => withinLimit,
      exomemRateLimitResetSeconds: async () => {
        if (resetSeconds instanceof Error) throw resetSeconds;
        return resetSeconds;
      },
      clientAddressKey: () => "198.51.100.7",
      EXOMEM_RATE_LIMITS: { oauthClientRegisterIp: RULE },
    },
  });
  mock.module("@/lib/exomem-hosted/oauth-store", {
    namedExports: {
      genericClientLaneEnabled: async () => laneEnabled,
      registerGenericMcpClient: async () => {
        registerCalls += 1;
        return registered;
      },
    },
  });
});

after(() => mock.reset());

beforeEach(() => {
  withinLimit = true;
  laneEnabled = true;
  resetSeconds = 337;
  registerCalls = 0;
  registered = {
    clientId: "client-1",
    clientName: "An assistant",
    redirectUris: ["https://assistant.example/callback"],
    issuedAt: new Date("2026-12-05T10:00:00Z"),
  };
});

const registration = {
  redirect_uris: ["https://assistant.example/callback"],
  token_endpoint_auth_method: "none",
  client_name: "An assistant",
};

async function register(body: unknown = registration): Promise<Response> {
  const { POST } = await import("../route");
  const quiet = console.error;
  console.error = () => undefined;
  try {
    return await POST(
      new Request("https://substratesystems.io/api/exomem/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    );
  } finally {
    console.error = quiet;
  }
}

describe("POST /api/exomem/oauth/register", () => {
  // An assistant that registers a client for each user from its own servers reads an empty 404 as a
  // route that does not exist and gives up, so the limit answers with its wait while the lane is on.
  it("answers a spent network limit with 429 and the wait, while the lane is enabled", async () => {
    withinLimit = false;
    const response = await register();
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "337");
    assert.equal(await response.text(), "");
    assert.equal(registerCalls, 0, "a limited request registers nothing");
  });

  it("falls back to the whole window when the wait cannot be read", async () => {
    withinLimit = false;
    resetSeconds = new Error("database unavailable");
    const response = await register();
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), String(RULE.windowSeconds));
  });

  // A caller that floods a disabled lane must not learn from the answer that the lane exists.
  it("keeps the empty 404 for a spent network limit while the lane is disabled", async () => {
    withinLimit = false;
    laneEnabled = false;
    const response = await register();
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("retry-after"), null);
    assert.equal(await response.text(), "");
  });

  it("keeps the empty 404 for a malformed request and for a full partition", async () => {
    const malformed = await register({ redirect_uris: "not a list" });
    assert.equal(malformed.status, 404);
    assert.equal(await malformed.text(), "");
    assert.equal(registerCalls, 0);

    registered = null;
    const full = await register();
    assert.equal(full.status, 404);
    assert.equal(full.headers.get("retry-after"), null);
    assert.equal(await full.text(), "");
  });

  it("registers a client within the limit", async () => {
    const response = await register();
    assert.equal(response.status, 201);
    const body = (await response.json()) as { client_id?: string };
    assert.equal(body.client_id, "client-1");
  });
});
