import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";

const RULE = { scope: "test-register", limit: 500, windowSeconds: 600 };
const PREFIX_RULE = { scope: "test-register-48", limit: 5000, windowSeconds: 600 };

let withinLimit = true;
let prefixWithinLimit = true;
let callerAddress = "198.51.100.7";
let takes: Array<{ scope: string; key: string }> = [];
let laneEnabled = true;
let resetSeconds: number | Error = 337;
let registered: {
  clientId: string;
  clientName: string | null;
  redirectUris: string[];
  issuedAt: Date;
} | null;
let registerCalls = 0;
let underPressure: boolean | Error = true;
let pressureReads = 0;
let lastRegistration: { redirectUris: string[] } | null = null;

before(() => {
  mock.module("@/lib/exomem-hosted/rate-limit", {
    namedExports: {
      takeExomemRateLimit: async (rule: { scope: string }, key: string) => {
        takes.push({ scope: rule.scope, key });
        return rule.scope === PREFIX_RULE.scope ? prefixWithinLimit : withinLimit;
      },
      exomemRateLimitResetSeconds: async (rule: { scope: string }) => {
        if (resetSeconds instanceof Error) throw resetSeconds;
        return rule.scope === PREFIX_RULE.scope ? 411 : resetSeconds;
      },
      clientAddressKey: () => callerAddress,
      EXOMEM_RATE_LIMITS: {
        oauthClientRegisterIp: RULE,
        oauthClientRegisterIpv6Prefix: PREFIX_RULE,
      },
    },
  });
  mock.module("@/lib/exomem-hosted/oauth-store", {
    namedExports: {
      genericClientLaneEnabled: async () => laneEnabled,
      genericPartitionUnderPressure: async () => {
        pressureReads += 1;
        if (underPressure instanceof Error) throw underPressure;
        return underPressure;
      },
      registerGenericMcpClient: async (registration: { redirectUris: string[] }) => {
        registerCalls += 1;
        lastRegistration = registration;
        // The store keeps what it is given, as the real one does.
        return registered && { ...registered, redirectUris: registration.redirectUris };
      },
    },
  });
});

after(() => mock.reset());

beforeEach(() => {
  withinLimit = true;
  prefixWithinLimit = true;
  callerAddress = "198.51.100.7";
  takes = [];
  laneEnabled = true;
  resetSeconds = 337;
  registerCalls = 0;
  underPressure = true;
  pressureReads = 0;
  lastRegistration = null;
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

  // One holder of a /48 owns 65,536 /64 keys, so the /64 key alone does not bound what it writes.
  it("limits an IPv6 caller by its /48 as well under pressure, with the /48's own wait", async () => {
    callerAddress = "2001:db8:1:2::9";
    underPressure = true;
    prefixWithinLimit = false;
    const response = await register();
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "411");
    assert.deepEqual(takes, [
      { scope: RULE.scope, key: "2001:db8:1:2::/64" },
      { scope: PREFIX_RULE.scope, key: "2001:db8:1::/48" },
    ]);
    assert.equal(registerCalls, 0, "a caller over its /48 registers nothing");
  });

  it("spends from the /48 only for a request that its /64 admitted, and never for IPv4", async () => {
    callerAddress = "2001:db8:1:2::9";
    withinLimit = false;
    assert.equal((await register()).status, 429);
    assert.deepEqual(takes, [{ scope: RULE.scope, key: "2001:db8:1:2::/64" }]);

    takes = [];
    withinLimit = true;
    callerAddress = "198.51.100.7";
    assert.equal((await register()).status, 201);
    assert.deepEqual(takes, [{ scope: RULE.scope, key: "198.51.100.7" }]);
    assert.equal(pressureReads, 0, "the partition is read only where the /48 key could apply");
  });

  // Unrelated customers share a /48, so a neighbour that spent the budget must not make an
  // assistant on the same /48 wait while the partition has room and nobody's slot is at risk.
  it("leaves the /48 key out while the partition has room", async () => {
    callerAddress = "2001:db8:1:2::9";
    underPressure = false;
    prefixWithinLimit = false;
    const response = await register();
    assert.equal(response.status, 201);
    assert.deepEqual(takes, [{ scope: RULE.scope, key: "2001:db8:1:2::/64" }]);
    assert.equal(registerCalls, 1);
  });

  it("keeps the /48 key when the partition's room cannot be read", async () => {
    callerAddress = "2001:db8:1:2::9";
    underPressure = new Error("database unavailable");
    prefixWithinLimit = false;
    const response = await register();
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "411");
    assert.equal(registerCalls, 0);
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

  it("keeps the empty 404 for a malformed request", async () => {
    const malformed = await register({ redirect_uris: "not a list" });
    assert.equal(malformed.status, 404);
    assert.equal(await malformed.text(), "");
    assert.equal(registerCalls, 0);
  });

  // The sweep frees slots once a minute, so an assistant that registers a client for each user
  // retries after that wait instead of reading a 404 as a route that does not exist.
  it("answers a full partition with 429 and a wait while the lane is enabled, and 404 while it is disabled", async () => {
    registered = null;
    const full = await register();
    assert.equal(full.status, 429);
    assert.equal(full.headers.get("retry-after"), "60");
    assert.equal(await full.text(), "");

    laneEnabled = false;
    const disabled = await register();
    assert.equal(disabled.status, 404);
    assert.equal(disabled.headers.get("retry-after"), null);
    assert.equal(await disabled.text(), "");
  });

  // RFC 7591 section 3.2.1: the answer states the redirects the server registered, so a client that
  // sent an entry it cannot use next to a usable one learns which one stands.
  it("registers the admissible redirects of a mixed list and answers with exactly those", async () => {
    const response = await register({
      ...registration,
      redirect_uris: ["not a uri", "cursor://anysphere.cursor-mcp/oauth/callback", "javascript:1"],
    });
    assert.equal(response.status, 201);
    const body = (await response.json()) as { redirect_uris?: string[] };
    assert.deepEqual(lastRegistration?.redirectUris, [
      "cursor://anysphere.cursor-mcp/oauth/callback",
    ]);
    assert.deepEqual(body.redirect_uris, ["cursor://anysphere.cursor-mcp/oauth/callback"]);
  });

  it("registers a client within the limit", async () => {
    const response = await register();
    assert.equal(response.status, 201);
    const body = (await response.json()) as { client_id?: string };
    assert.equal(body.client_id, "client-1");
  });
});
