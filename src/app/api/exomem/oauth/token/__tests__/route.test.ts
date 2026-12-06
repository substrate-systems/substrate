import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { digestSecret } from "@/lib/exomem-hosted/security";

// A real authorization code and a real PKCE verifier in shape, so the route gets
// past its own field checks and the log assertions below are about a request that
// carried genuine secrets rather than obvious junk.
const CODE = Buffer.alloc(32, 9).toString("base64url");
const VERIFIER = "v".repeat(64);
const REFRESH = Buffer.alloc(32, 11).toString("base64url");
const RESOURCE = "https://gateway.example.test/mcp";
// Another person's refresh token: a real token in shape, distinct for each number.
const refreshTokenOf = (person: number) =>
  Buffer.concat([Buffer.alloc(28, 13), Buffer.from([0, 0, 0, person])]).toString("base64url");

let exchangeResult: unknown = null;
let rotateResult: unknown = null;
let rotatedResource: string | null = null;
let exchangedResource: string | null | undefined;
let clientRegistered = true;
// A connector's cached metadata, and whether fetching it again succeeds.
let metadataFresh = true;
let refetchSucceeds = false;
// Whether the presented refresh token is live, and whether a rotation spent it.
let refreshLive = true;
let refreshSpent = false;
// Runs when the route asks for the metadata state, after its rotation was refused.
let beforeMetadataState: (() => void) | null = null;
// Fetches of the connector's metadata, and the failures counted against its
// limit, which the rate-limit mock below keeps like one real bucket.
let refetches = 0;
let refetchFailures = 0;
const REFETCH_FAILURE_SCOPE = "test-connector-metadata-refetch-failure";
const REFETCH_FAILURE_LIMIT = 10;
// Presentations counted per family, like the real bucket keyed on the token family a credential
// names.
const FAMILY_SCOPE = "test-token-family";
const FAMILY_LIMIT = 3;
const familyPresentations = new Map<string, number>();
// Which family a live refresh token names for the client that holds it, keyed `client:digest`; a
// credential that no live row of that client holds is absent.
const familyOfRefresh = new Map<string, string>();
// Every call counted per network key, like the real coarse ceiling taken before the form is read.
const CEILING_SCOPE = "test-token-ceiling";
// Unlimited unless a case sets it, so the other cases never meet the ceiling.
let ceilingLimit = Number.POSITIVE_INFINITY;
const networkCalls = new Map<string, number>();
// When set, every rule that the route has no case for is spent, so any limit added after the
// credential is checked would turn a refusal into a 429.
let otherRulesSpent = false;
let callerAddress = "198.51.100.7";

before(() => {
  process.env.EXOMEM_CLOUD_MCP_URL = RESOURCE;
  process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp";
  mock.module("@/lib/exomem-hosted/cloud-oauth", {
    namedExports: {
      assertGrantOwnsCloudCell: async () => undefined,
      CloudPrincipalHasNoCellError: class extends Error {},
    },
  });
  mock.module("@/lib/exomem-hosted/rate-limit", {
    namedExports: {
      takeExomemRateLimit: async (rule: { scope: string }, key: string) => {
        if (rule.scope === FAMILY_SCOPE) {
          const count = (familyPresentations.get(key) ?? 0) + 1;
          familyPresentations.set(key, count);
          return count <= FAMILY_LIMIT;
        }
        if (rule.scope === CEILING_SCOPE) {
          const count = (networkCalls.get(key) ?? 0) + 1;
          networkCalls.set(key, count);
          return count <= ceilingLimit;
        }
        if (rule.scope !== REFETCH_FAILURE_SCOPE) return !otherRulesSpent;
        refetchFailures += 1;
        return refetchFailures <= REFETCH_FAILURE_LIMIT;
      },
      exomemRateLimitHasRoom: async () => refetchFailures < REFETCH_FAILURE_LIMIT,
      clientAddressKey: () => callerAddress,
      EXOMEM_RATE_LIMITS: {
        oauthTokenFamily: { scope: FAMILY_SCOPE, limit: FAMILY_LIMIT, windowSeconds: 300 },
        oauthTokenIp: { scope: CEILING_SCOPE, limit: 2, windowSeconds: 60 },
        oauthConnectorMetadataRefetchFailureClient: {
          scope: REFETCH_FAILURE_SCOPE,
          limit: REFETCH_FAILURE_LIMIT,
          windowSeconds: 600,
        },
      },
    },
  });
  mock.module("@/lib/exomem-hosted/oauth-store", {
    namedExports: {
      issueOAuthTokensFromCodeAtomic: async (input: { resource: string | null }) => {
        exchangedResource = input.resource;
        return exchangeResult;
      },
      oauthClientIsRegistered: async () => clientRegistered,
      findLiveRefreshTokenFamilyId: async (digest: Buffer, clientId: string) =>
        familyOfRefresh.get(`${clientId}:${digest.toString("hex")}`) ?? null,
      refreshCimdMetadataState: async () => {
        beforeMetadataState?.();
        if (!refreshLive || !clientRegistered) return "not_eligible";
        return metadataFresh ? "fresh" : "lapsed";
      },
      registerAdmittedCimdClient: async () => {
        refetches += 1;
        if (!refetchSucceeds) return null;
        metadataFresh = true;
        return { id: "client-row" };
      },
      // Rotation needs fresh metadata, as the store's admission predicate does,
      // and spends the refresh token only when it issues.
      rotateOAuthRefreshTokenAtomic: async (input: { resource: string }) => {
        rotatedResource = input.resource;
        if (!metadataFresh || !refreshLive || refreshSpent || !rotateResult) return null;
        refreshSpent = true;
        return rotateResult;
      },
    },
  });
});

after(() => {
  delete process.env.EXOMEM_CLOUD_MCP_URL;
  delete process.env.EXOMEM_CLOUD_MCP_PATH;
  mock.reset();
});

beforeEach(() => {
  exchangeResult = null;
  rotateResult = null;
  clientRegistered = true;
  metadataFresh = true;
  refetchSucceeds = false;
  refreshLive = true;
  refreshSpent = false;
  beforeMetadataState = null;
  refetches = 0;
  refetchFailures = 0;
  familyPresentations.clear();
  familyOfRefresh.clear();
  networkCalls.clear();
  ceilingLimit = Number.POSITIVE_INFINITY;
  otherRulesSpent = false;
  callerAddress = "198.51.100.7";
});

function post(fields: Record<string, string>): Request {
  return new Request("https://substratesystems.io/api/exomem/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

// The route runs `digestSecret`, which needs a control-plane key. Supplied here
// rather than read from the environment so this passes in CI, which sets none.
async function withControlPlaneKey<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.EXOMEM_CONTROL_PLANE_KEY;
  process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 7).toString("base64url");
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.EXOMEM_CONTROL_PLANE_KEY;
    else process.env.EXOMEM_CONTROL_PLANE_KEY = previous;
  }
}

interface OAuthTokenLogRecord {
  event?: string;
  stage?: string;
  client_id?: string;
  redirect_uri?: string;
  resource_matches?: boolean;
  field_names?: string[];
  code_wellformed?: boolean;
  verifier_wellformed?: boolean;
  grant_type?: string;
  [key: string]: unknown;
}

async function capture(
  request: Request
): Promise<{ response: Response; record: OAuthTokenLogRecord | undefined }> {
  const errors: unknown[] = [];
  const restore = console.error;
  console.error = (value: unknown) => errors.push(value);
  try {
    const { POST } = await import("../route");
    const response = await POST(request);
    return { response, record: errors.at(-1) as OAuthTokenLogRecord | undefined };
  } finally {
    console.error = restore;
  }
}

describe("POST /api/exomem/oauth/token", () => {
  // On 2026-08-22 a real connector's exchange failed here and the route logged
  // nothing at all, so a fail-closed contract-state refusal was indistinguishable
  // from a consumed code, an expired code, a PKCE mismatch or a redirect_uri
  // mismatch. Attributing it meant reading a seventy-line SQL predicate and
  // querying rows by hand. The response must stay a bare `invalid_grant`; the log
  // must not.
  it("names the gate that refused a code exchange, without logging the code", async () => {
    const { response, record } = await withControlPlaneKey(() =>
      capture(
        post({
          grant_type: "authorization_code",
          code: CODE,
          client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
          code_verifier: VERIFIER,
          resource: RESOURCE,
        })
      )
    );

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_grant" });
    assert.equal(record?.event, "exomem_oauth_token_rejection");
    assert.equal(record?.stage, "code_exchange");
    // The client and redirect are what let an operator find the code row by hand.
    assert.equal(record?.client_id, "https://claude.ai/oauth/mcp-oauth-client-metadata");
    assert.equal(record?.redirect_uri, "https://claude.ai/api/mcp/auth_callback");

    const serialized = JSON.stringify(record);
    assert.ok(!serialized.includes(CODE), "the authorization code must never reach the log");
    assert.ok(!serialized.includes(VERIFIER), "the PKCE verifier must never reach the log");
  });

  // A `resource` the client got wrong is answered identically to a missing field,
  // and it is the one an MCP client is most likely to get wrong by itself.
  it("distinguishes a wrong resource from a malformed field set", async () => {
    const { response, record } = await capture(
      post({
        grant_type: "authorization_code",
        code: CODE,
        client_id: "client-1",
        redirect_uri: "https://client.example/callback",
        code_verifier: VERIFIER,
        resource: "https://substratesystems.io/api/exomem/mcp/v2",
      })
    );

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_request" });
    assert.equal(record?.stage, "code_fields");
    assert.equal(record?.resource_matches, false);
    assert.ok(record?.field_names?.includes("code_verifier"), "field names locate the caller's bug");
    assert.ok(
      !JSON.stringify(record).includes(VERIFIER),
      "naming a field must not record its value"
    );
  });

  // An MCP client may name no `resource` at the exchange, which RFC 8707 allows.
  // The route must hand the store no resource, so the token keeps the code's own.
  it("exchanges a code whose request names no resource, keeping the code's resource", async () => {
    exchangeResult = {
      grantId: "grant-1",
      familyId: "family-1",
      clientId: "client-1",
      resource: RESOURCE,
      scopes: ["exomem.read", "exomem.write"],
      refreshInserted: true,
    };
    const { response } = await withControlPlaneKey(() =>
      capture(
        post({
          grant_type: "authorization_code",
          code: CODE,
          client_id: "client-1",
          redirect_uri: "https://client.example/callback",
          code_verifier: VERIFIER,
        })
      )
    );

    assert.equal(response.status, 200);
    assert.equal(exchangedResource, null);
  });

  it("separates a malformed code from a malformed verifier", async () => {
    const { record } = await withControlPlaneKey(() =>
      capture(
        post({
          grant_type: "authorization_code",
          code: CODE,
          client_id: "client-1",
          redirect_uri: "https://client.example/callback",
          code_verifier: "short",
          resource: RESOURCE,
        })
      )
    );

    assert.equal(record?.stage, "code_shape");
    assert.equal(record?.code_wellformed, true);
    assert.equal(record?.verifier_wellformed, false);
  });

  // Rotation answers null for a replayed refresh token, which revokes the whole
  // family. Without this line a replay is invisible to the operator.
  it("names a refused refresh rotation without logging the refresh token", async () => {
    const { response, record } = await withControlPlaneKey(() =>
      capture(
        post({
          grant_type: "refresh_token",
          refresh_token: REFRESH,
          client_id: "client-1",
          resource: RESOURCE,
        })
      )
    );

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_grant" });
    assert.equal(record?.stage, "refresh_rotation");
    assert.ok(
      !JSON.stringify(record).includes(REFRESH),
      "the refresh token must never reach the log"
    );
  });

  // A retired generic client's app keeps sending its old client ID. MCP SDK
  // clients register again only on invalid_client; on invalid_grant they retry
  // the dead ID at /authorize, which refuses it without a redirect.
  const refusedGrants: Array<{ kind: string; fields: Record<string, string> }> = [
    {
      kind: "code exchange",
      fields: {
        grant_type: "authorization_code",
        code: CODE,
        client_id: "retired-client",
        redirect_uri: "http://127.0.0.1:43123/callback",
        code_verifier: VERIFIER,
        resource: RESOURCE,
      },
    },
    {
      kind: "refresh",
      fields: {
        grant_type: "refresh_token",
        refresh_token: REFRESH,
        client_id: "retired-client",
        resource: RESOURCE,
      },
    },
  ];
  for (const grant of refusedGrants) {
    it(`answers invalid_client to a ${grant.kind} from a client that holds no registration`, async () => {
      clientRegistered = false;
      const { response, record } = await withControlPlaneKey(() => capture(post(grant.fields)));

      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "invalid_client" });
      assert.equal(record?.client_registered, false);
    });
  }

  // Go's golang.org/x/oauth2 sends no `resource` on refresh, which RFC 8707
  // allows. Requiring it signed every such client out when its access token
  // expired. The route must hand the store no resource, so the store keeps the
  // grant's own instead of trusting one the request did not name.
  it("refreshes a token whose request names no resource, keeping the grant's resource", async () => {
    rotateResult = {
      grantId: "grant-1",
      familyId: "family-1",
      clientId: "generic-client",
      resource: RESOURCE,
      scopes: ["exomem.read", "exomem.write"],
    };
    const { response } = await withControlPlaneKey(() =>
      capture(
        post({
          grant_type: "refresh_token",
          refresh_token: REFRESH,
          client_id: "generic-client",
        })
      )
    );

    assert.equal(response.status, 200);
    const body = (await response.json()) as { access_token?: string; refresh_token?: string };
    assert.ok(body.access_token && body.refresh_token);
    assert.equal(rotatedResource, null);
  });

  // A connector's metadata document is cached for a day, and refresh needs it
  // fresh. Before the re-fetch, every ChatGPT connector had to be connected
  // again a day after its last authorization.
  it("fetches a connector's expired metadata again at refresh, then rotates", async () => {
    metadataFresh = false;
    refetchSucceeds = true;
    rotateResult = {
      grantId: "grant-1",
      familyId: "family-1",
      clientId: "c",
      resource: RESOURCE,
      scopes: ["exomem.read"],
    };
    const { response } = await withControlPlaneKey(() =>
      capture(
        post({
          grant_type: "refresh_token",
          refresh_token: REFRESH,
          client_id: "https://chatgpt.example.test/client.json",
          resource: RESOURCE,
        })
      )
    );

    assert.equal(response.status, 200);
    const body = (await response.json()) as { access_token?: string; refresh_token?: string };
    assert.ok(body.access_token && body.refresh_token);
  });

  // In a herd, another request's fetch can commit after this request's rotation
  // was refused. invalid_grant here would make a live token's client drop it.
  it("rotates again when another request's fetch made the metadata fresh in between", async () => {
    metadataFresh = false;
    refetchSucceeds = false;
    beforeMetadataState = () => {
      metadataFresh = true;
    };
    rotateResult = {
      grantId: "grant-1",
      familyId: "family-1",
      clientId: "c",
      resource: RESOURCE,
      scopes: ["exomem.read"],
    };
    const { response } = await withControlPlaneKey(() =>
      capture(
        post({
          grant_type: "refresh_token",
          refresh_token: REFRESH,
          client_id: "https://claude.example.test/client.json",
          resource: RESOURCE,
        })
      )
    );

    assert.equal(response.status, 200);
    assert.equal(refetches, 0);
  });

  // Many clients drop their tokens on invalid_grant. A failed fetch at a shared
  // client's expiry must leave every user's refresh token working.
  it("answers a retryable server error when the metadata cannot be fetched, and keeps the refresh token", async () => {
    metadataFresh = false;
    refetchSucceeds = false;
    rotateResult = {
      grantId: "grant-1",
      familyId: "family-1",
      clientId: "c",
      resource: RESOURCE,
      scopes: ["exomem.read"],
    };
    const refresh = () =>
      withControlPlaneKey(() =>
        capture(
          post({
            grant_type: "refresh_token",
            refresh_token: REFRESH,
            client_id: "https://chatgpt.example.test/client.json",
            resource: RESOURCE,
          })
        )
      );

    const { response, record } = await refresh();
    assert.equal(response.status, 503);
    assert.equal(((await response.json()) as { error?: string }).error, "server_error");
    assert.equal(record?.stage, "refresh_metadata_unavailable");
    assert.equal(refreshSpent, false);

    refetchSucceeds = true;
    assert.equal((await refresh()).response.status, 200);
  });

  it("keeps invalid_grant for a refresh token that is not live while the metadata lapsed", async () => {
    metadataFresh = false;
    refreshLive = false;
    const { response } = await withControlPlaneKey(() =>
      capture(
        post({
          grant_type: "refresh_token",
          refresh_token: REFRESH,
          client_id: "https://chatgpt.example.test/client.json",
          resource: RESOURCE,
        })
      )
    );

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_grant" });
    assert.equal(refetches, 0);
  });

  // One claude.ai client ID serves every Claude user. When its metadata lapses,
  // each refresh that arrives while the first fetch runs fetches too, and none
  // of them may be refused for it.
  it("never refuses a herd of refreshes whose re-fetches succeed", async () => {
    refetchSucceeds = true;
    rotateResult = {
      grantId: "grant-1",
      familyId: "family-1",
      clientId: "c",
      resource: RESOURCE,
      scopes: ["exomem.read"],
    };
    const herd = REFETCH_FAILURE_LIMIT * 3;
    for (let refresh = 0; refresh < herd; refresh += 1) {
      // Each refresh is another user's token, arriving while the metadata lapsed.
      metadataFresh = false;
      refreshSpent = false;
      const { response } = await withControlPlaneKey(() =>
        capture(
          post({
            grant_type: "refresh_token",
            refresh_token: refreshTokenOf(refresh),
            client_id: "https://claude.example.test/client.json",
            resource: RESOURCE,
          })
        )
      );
      assert.equal(response.status, 200);
    }
    assert.equal(refetches, herd);
  });

  // A document that keeps failing must not be fetched on every refresh.
  it("answers without a fetch once repeated failures spend the limit", async () => {
    metadataFresh = false;
    refetchSucceeds = false;
    for (let refresh = 0; refresh <= REFETCH_FAILURE_LIMIT; refresh += 1) {
      const { response } = await withControlPlaneKey(() =>
        capture(
          post({
            grant_type: "refresh_token",
            refresh_token: refreshTokenOf(refresh),
            client_id: "https://chatgpt.example.test/client.json",
            resource: RESOURCE,
          })
        )
      );
      assert.equal(response.status, 503);
    }
    assert.equal(refetches, REFETCH_FAILURE_LIMIT);
  });

  // move-cloud-to-evermatter-hosts: once the new host leads the accepted list, an app
  // connected through the old host still refreshes with the resource it holds.
  it("refreshes with the old resource while the new host leads the accepted list", async () => {
    const previous = process.env.EXOMEM_CLOUD_MCP_URLS;
    process.env.EXOMEM_CLOUD_MCP_URLS = `https://mcp.example.test/mcp, ${RESOURCE}`;
    metadataFresh = true;
    refreshLive = true;
    refreshSpent = false;
    rotatedResource = null;
    rotateResult = {
      grantId: "grant-1",
      familyId: "family-1",
      clientId: "c",
      resource: RESOURCE,
      scopes: ["exomem.read", "exomem.write"],
    };
    try {
      const { response } = await withControlPlaneKey(() =>
        capture(
          post({
            grant_type: "refresh_token",
            refresh_token: REFRESH,
            client_id: "client-1",
            resource: RESOURCE,
          })
        )
      );
      assert.equal(response.status, 200);
      assert.equal(rotatedResource, RESOURCE);

      process.env.EXOMEM_CLOUD_MCP_URLS = "https://mcp.example.test/mcp";
      const unlisted = await withControlPlaneKey(() =>
        capture(
          post({
            grant_type: "refresh_token",
            refresh_token: REFRESH,
            client_id: "client-1",
            resource: "https://elsewhere.example.test/mcp",
          })
        )
      );
      assert.equal(unlisted.response.status, 400);
      assert.deepEqual(await unlisted.response.json(), { error: "invalid_request" });
    } finally {
      if (previous === undefined) delete process.env.EXOMEM_CLOUD_MCP_URLS;
      else process.env.EXOMEM_CLOUD_MCP_URLS = previous;
    }
  });

  const refreshBy = (token: string) =>
    withControlPlaneKey(() =>
      capture(
        post({
          grant_type: "refresh_token",
          refresh_token: token,
          client_id: "client-1",
          resource: RESOURCE,
        })
      )
    );

  // One live refresh token presented again and again writes a token row each time. The limit is
  // on the token family that a real credential names, and must stop only that family: one client
  // ID used on two devices puts two families on the same grant, and the second device keeps working.
  it("refuses a family's refresh token presented past the family's limit and still serves another family", async () => {
    const OTHER_REFRESH = refreshTokenOf(99);
    familyOfRefresh.set(`client-1:${digestSecret(REFRESH).toString("hex")}`, "family-1");
    familyOfRefresh.set(`client-1:${digestSecret(OTHER_REFRESH).toString("hex")}`, "family-2");
    // Each network address presents only twice, so only the family's own limit can refuse the fourth call.
    const presentFrom = async (address: string, token: string) => {
      callerAddress = address;
      return refreshBy(token);
    };

    for (let attempt = 0; attempt < FAMILY_LIMIT; attempt += 1) {
      assert.equal((await presentFrom(`198.51.100.${attempt}`, REFRESH)).response.status, 400);
    }
    rotatedResource = null;
    const limited = await presentFrom("198.51.100.200", REFRESH);
    assert.equal(limited.response.status, 429);
    assert.deepEqual(await limited.response.json(), { error: "temporarily_unavailable" });
    assert.equal(limited.response.headers.get("retry-after"), "300");
    assert.equal(rotatedResource, null, "a limited presentation must not reach the store");
    assert.equal((await presentFrom("198.51.100.201", OTHER_REFRESH)).response.status, 400);
  });

  // A thief replays a leaked refresh token that the client already spent, or presents it as another
  // client. Neither is the live token of the presenting client, so neither may spend the family.
  it("takes no family row for a token that is not live for the presenting client", async () => {
    familyOfRefresh.set(`client-1:${digestSecret(REFRESH).toString("hex")}`, "family-1");
    for (let attempt = 0; attempt < FAMILY_LIMIT + 2; attempt += 1) {
      const { response } = await withControlPlaneKey(() =>
        capture(
          post({
            grant_type: "refresh_token",
            refresh_token: REFRESH,
            client_id: "client-2",
            resource: RESOURCE,
          })
        )
      );
      assert.equal(response.status, 400);
    }
    assert.equal(familyPresentations.size, 0);
  });

  it("takes no family row for a refresh token that no row holds", async () => {
    // The credential names no family, so presenting it past the family limit is still a plain refusal.
    for (let attempt = 0; attempt < FAMILY_LIMIT + 2; attempt += 1) {
      callerAddress = `198.51.100.${attempt}`;
      assert.equal((await refreshBy(refreshTokenOf(attempt))).response.status, 400);
    }
    assert.equal(familyPresentations.size, 0);
  });

  // An assistant's servers exchange for all its users from one network address. `invalid_client` is what
  // tells an MCP client to register again, and a stranger who shares that network address must not be
  // able to keep it from them: a refusal is always the real answer, however many came before it.
  it("answers every refused call with its real 400 or 401, however many refusals the network address has sent", async () => {
    const exchangeCode = () =>
      withControlPlaneKey(() =>
        capture(
          post({
            grant_type: "authorization_code",
            code: CODE,
            client_id: "client-1",
            redirect_uri: "https://client.example/callback",
            code_verifier: VERIFIER,
            resource: RESOURCE,
          })
        )
      );
    otherRulesSpent = true;
    exchangeResult = null;
    for (let attempt = 0; attempt < 500; attempt += 1) {
      assert.equal((await exchangeCode()).response.status, 400);
    }
    clientRegistered = false;
    const unknownClient = await exchangeCode();
    assert.equal(unknownClient.response.status, 401);
    assert.deepEqual(await unknownClient.response.json(), { error: "invalid_client" });
    clientRegistered = true;

    exchangeResult = { scopes: ["exomem.read", "exomem.write"], refreshInserted: true };
    assert.equal((await exchangeCode()).response.status, 200, "a valid code exchange is served");
    rotateResult = {
      grantId: "grant-1",
      familyId: "family-1",
      clientId: "client-1",
      resource: RESOURCE,
      scopes: ["exomem.read", "exomem.write"],
    };
    assert.equal((await refreshBy(REFRESH)).response.status, 200, "a valid refresh is served");
  });

  // One network address must not open unbounded transactions: past the coarse ceiling the endpoint
  // answers 429 without reading the form or calling the token store.
  it("refuses past the coarse ceiling before reading the form", async () => {
    ceilingLimit = 2;
    exchangeResult = { scopes: ["exomem.read", "exomem.write"], refreshInserted: true };
    const exchange = () =>
      post({
        grant_type: "authorization_code",
        code: CODE,
        client_id: "client-1",
        redirect_uri: "https://client.example/callback",
        code_verifier: VERIFIER,
        resource: RESOURCE,
      });
    for (let call = 0; call < ceilingLimit; call += 1) {
      assert.equal((await withControlPlaneKey(() => capture(exchange()))).response.status, 200);
    }
    const request = exchange();
    const limited = await withControlPlaneKey(() => capture(request));
    assert.equal(limited.response.status, 429);
    assert.equal(request.bodyUsed, false, "the form is never read");
  });

  it("keys the coarse ceiling on an IPv6 address's /64", async () => {
    ceilingLimit = 2;
    for (let attempt = 0; attempt < ceilingLimit; attempt += 1) {
      callerAddress = `2001:db8:1:2:${attempt}::1`;
      assert.equal((await refreshBy(REFRESH)).response.status, 400);
    }
    callerAddress = "2001:db8:1:2:ffff::9";
    assert.equal((await refreshBy(REFRESH)).response.status, 429);
    callerAddress = "2001:db8:1:3::1";
    assert.equal(
      (await refreshBy(REFRESH)).response.status,
      400,
      "the next /64 is a different key"
    );
  });

  it("names an unsupported grant type", async () => {
    const { record } = await capture(post({ grant_type: "client_credentials" }));
    assert.equal(record?.stage, "grant_type");
    assert.equal(record?.grant_type, "client_credentials");
  });

  it("still issues a token when the store admits the exchange", async () => {
    exchangeResult = { scopes: ["exomem.read", "exomem.write"], refreshInserted: true };
    const { response } = await withControlPlaneKey(() =>
      capture(
        post({
          grant_type: "authorization_code",
          code: CODE,
          client_id: "client-1",
          redirect_uri: "https://client.example/callback",
          code_verifier: VERIFIER,
          resource: RESOURCE,
        })
      )
    );

    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.token_type, "Bearer");
    // Grants store the legacy names; the client sees the Evermatter names.
    assert.equal(body.scope, "evermatter.read evermatter.write");
    assert.ok(body.access_token, "an admitted exchange must return an access token");
    assert.ok(body.refresh_token, "an admitted exchange must return a refresh token");
  });
});
