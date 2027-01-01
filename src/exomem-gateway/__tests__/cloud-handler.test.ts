import assert from "node:assert/strict";
import crypto, { createHash, createHmac, generateKeyPairSync, verify } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";
import { resolve } from "node:path";
import { inspect } from "node:util";
import { decodeJwt, jwtVerify, SignJWT } from "jose";
import { deriveCloudCellBearer } from "../../lib/exomem-hosted/cloud-cell-bearer";
import { __setExomemTransactionForTests, withExomemTransaction } from "../../lib/exomem-hosted/db";
import {
  loadExomemCloudConfig,
  type ExomemCloudConfig,
} from "../../lib/exomem-hosted/cloud-config";
import {
  cloudBearerChallenge,
  type ActiveCloudOAuthAccessToken,
} from "../../lib/exomem-hosted/cloud-oauth";
import { EXOMEM_RATE_LIMITS } from "../../lib/exomem-hosted/rate-limit";
import type { ActiveCloudServiceCredential } from "../../lib/exomem-hosted/cloud-service-credentials";
import { GATEWAY_WAIT_MS } from "../../lib/exomem/gateway-wait";
import { cloudCallCounts } from "../cloud-call-slots";
import {
  buildCloudProtectedResourceMetadata,
  handleCloudDiscoveryRequest,
  handleCloudDownloadRequest,
  handleCloudImportRecipientRequest,
  handleCloudMcpRequest,
  handleCloudUploadRequest,
  resetCloudGatewayConcurrencyForTests,
  type CloudGatewayDependencies,
} from "../cloud-handler";
import {
  CLOUD_DOWNLOAD_KEY_HEADER,
  signCloudDownloadKey,
  signCloudUploadRoute,
} from "../cloud-origin";
import {
  DOWNLOAD_TICKET_CONTRACT,
  EXAMPLE_CONFIG,
  EXAMPLE_EXPIRES_AT,
  EXAMPLE_LOGIN,
  EXAMPLE_SIGNING_KEY,
} from "./download-ticket-fixture";
import { testUpstream } from "./upstream-fixture";

// Task 3.6: the gateway Cloud handler (design D3), against a small real HTTP
// stand-in cell process — the real cell image is being built in a parallel
// lane and is not yet available. This exercises every wire-level behaviour
// (headers, streaming, error mapping) the design specifies; the end-to-end
// rehearsal reruns it against the real cell.

const TEST_CELL_ID = "aaaaaaaaaaaaaaaa";
const TEST_TOKEN_KEY = Buffer.alloc(32, 7);
const TEST_CLOUD_RESOURCE = "https://cloud.example.test/mcp/v1";
const EXPECTED_CELL_BEARER = deriveCloudCellBearer(TEST_TOKEN_KEY, TEST_CELL_ID);

const TEST_CONFIG: ExomemCloudConfig = {
  mcpUrl: TEST_CLOUD_RESOURCE,
  acceptedResources: [TEST_CLOUD_RESOURCE],
  mcpPath: "/api/exomem/cloud/mcp/v1",
  cellTokenKey: TEST_TOKEN_KEY,
};

const VALID_ACCESS: ActiveCloudOAuthAccessToken = {
  familyId: "family-1",
  grantId: "grant-1",
  userId: "user-1",
  tenantId: "tenant-1",
  clientId: "client-1",
  resource: TEST_CLOUD_RESOURCE,
  scopes: ["exomem.read", "exomem.write"],
  cellId: TEST_CELL_ID,
  cellNamespace: null,
  cellDesiredState: "running",
  client: {
    clientName: null,
    admissionMode: "cimd",
    platform: "claude",
    cimdHost: "claude.ai",
    clientContext: "conversation",
    redirectUris: ["https://chat.example.test/oauth/callback"],
  },
  firstParty: false,
  reset: null,
};

describe("Cloud import recipient at the gateway", () => {
  const importId = "1d4f6a2e-5b3c-4e7d-8f9a-0b1c2d3e4f5a";
  const bindingId = "0c74ffda-8a33-40f5-897f-45ad7df4a017";
  const podUid = "99d7c14b-abae-46ae-b10f-6efdb748c63e";
  const registrationId = "10c8c0ce-ff0b-4592-acb9-7dd228455387";
  const recipient = "age1lvyvwawkr0mcnnnncaghunadrqkmuf9e6507x9y920xxpp866cnql7dp2z";
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const serving = generateKeyPairSync("ed25519");
  const url = `https://gateway.example.test/import-recipient?import_id=${importId}`;
  const authorization = `Bearer ${"a".repeat(43)}`;
  const dependencies = {
    config: { ...TEST_CONFIG, artifactSigningKey: privateKey },
    upstream: testUpstream(),
    findAccessToken: async () => ({
      ...VALID_ACCESS,
      tenantId: "6f1c1b7e-2a4b-4c55-9d8e-0a1b2c3d4e5f",
      grantId: "1d4f6a2e-5b3c-4e7d-8f9a-0b1c2d3e4f5a",
      familyId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
    }),
    takeRateLimit: async () => true,
    findImportServingTarget: async () => ({
      binding_id: bindingId,
      pod_uid: podUid,
      pod_ip: "192.0.2.30",
      registration_id: registrationId,
      reply_key: serving.publicKey.export({ type: "spki", format: "der" }),
    }),
  } satisfies CloudGatewayDependencies;

  async function signedResponse(proof: string) {
    const signed_recipient = await new SignJWT({
      import_id: importId,
      recipient,
      cell_id: TEST_CELL_ID,
      storage_binding_id: bindingId,
      serving_pod_uid: podUid,
      registration_id: registrationId,
      challenge: decodeJwt(proof).jti,
    })
      .setProtectedHeader({ alg: "EdDSA", typ: "JWT" })
      .setAudience("exomem-import-recipient-response")
      .setIssuedAt()
      .setExpirationTime("10 seconds")
      .sign(serving.privateKey);
    return Response.json({ signed_recipient });
  }

  it("uses the authenticated cell and signs the exact import ID without passing the owner bearer", async () => {
    const request = new Request(url, { headers: { authorization } });
    const response = await handleCloudImportRecipientRequest(request, {
      ...dependencies,
      fetchCell: async (target, options) => {
        assert.equal(
          String(target),
          `http://192.0.2.30:8765/import-recipient?import_id=${importId}`
        );
        assert.equal(options?.redirect, "manual");
        const headers = new Headers(options?.headers);
        assert.equal(headers.get("authorization"), null);
        const proof = await jwtVerify(headers.get("x-exomem-cloud-origin")!, publicKey, {
          audience: "exomem-cloud-origin",
          issuer: TEST_CLOUD_RESOURCE,
        });
        assert.equal(proof.payload.cell_id, TEST_CELL_ID);
        assert.equal(proof.payload.purpose, "import-recipient");
        assert.equal(proof.payload.serving_pod_uid, podUid);
        assert.equal(proof.payload.storage_binding_id, bindingId);
        assert.equal(proof.payload.registration_id, registrationId);
        assert.equal(
          proof.payload.target_sha256,
          createHash("sha256").update(importId).digest("hex")
        );
        return signedResponse(headers.get("x-exomem-cloud-origin")!);
      },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      import_id: importId,
      recipient,
      storage_binding_id: bindingId,
      registration_id: registrationId,
    });
    assert.match(response.headers.get("cache-control")!, /no-store/);
  });

  it("refuses an unauthenticated owner before contacting a cell", async () => {
    const response = await handleCloudImportRecipientRequest(new Request(url), {
      ...dependencies,
      fetchCell: async () => assert.fail("the cell must not be contacted"),
    });
    assert.equal(response.status, 401);
  });

  it("returns promptly when the client disconnects during OAuth lookup", async () => {
    const stop = new AbortController();
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<null>();
    const response = handleCloudImportRecipientRequest(
      new Request(url, { headers: { authorization }, signal: stop.signal }),
      {
        ...dependencies,
        findAccessToken: () => {
          started.resolve();
          return pending.promise;
        },
        fetchCell: async () => assert.fail("a cancelled lookup cannot reach the serving Pod"),
      }
    );
    const releaseLookup = setTimeout(() => pending.resolve(null), 500);
    try {
      await started.promise;
      stop.abort();
      assert.equal((await response).status, 503);
    } finally {
      clearTimeout(releaseLookup);
      pending.resolve(null);
    }
  });

  /** Starts a request whose login lookup runs in the database until `finish`. */
  async function requestWithSlowLookup(t: TestContext, signal?: AbortSignal) {
    const started = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<void>();
    __setExomemTransactionForTests(async (work) => {
      started.resolve();
      await lookup.promise;
      return work(async () => ({ rows: [] }));
    });
    t.after(() => {
      lookup.resolve();
      __setExomemTransactionForTests(null);
    });
    let answered = false;
    const response = handleCloudImportRecipientRequest(
      new Request(url, { headers: { authorization }, signal }),
      { ...dependencies, findAccessToken: () => withExomemTransaction(async () => null) }
    ).finally(() => (answered = true));
    await started.promise;
    return { response, finish: lookup.resolve, answered: () => answered };
  }

  it("ends the request of a caller who left only when its database lookup has ended", async (t) => {
    const caller = new AbortController();
    const { response, finish, answered } = await requestWithSlowLookup(t, caller.signal);
    caller.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(answered(), false, "the server keeps the place while the lookup runs");
    finish();
    assert.equal((await response).status, 503);
  });

  it("answers a caller who is still there at the deadline, also while the lookup runs", async (t) => {
    // The deadline's own timer does not keep the process alive.
    const alive = setTimeout(() => undefined, 30_000);
    t.after(() => clearTimeout(alive));
    const { response } = await requestWithSlowLookup(t);
    assert.equal((await response).status, 503);
  });

  it("does not use a cell service when there is no verified serving Pod", async () => {
    const request = new Request(url, { headers: { authorization } });
    const response = await handleCloudImportRecipientRequest(request, {
      ...dependencies,
      findImportServingTarget: async () => undefined,
      fetchCell: async () => assert.fail("the cell must not be contacted"),
    });
    assert.equal(response.status, 503);
  });

  it("refuses an unsigned recipient response from the serving address", async () => {
    const response = await handleCloudImportRecipientRequest(
      new Request(url, { headers: { authorization } }),
      {
        ...dependencies,
        fetchCell: async () =>
          Response.json({
            import_id: importId,
            recipient,
          }),
      }
    );
    assert.equal(response.status, 502);
  });

  it("refuses a signed reply returned for an earlier lookup", async () => {
    const request = () => new Request(url, { headers: { authorization } });
    let reply: Response | undefined;
    const first = await handleCloudImportRecipientRequest(request(), {
      ...dependencies,
      fetchCell: async (_target, options) => {
        const proof = new Headers(options?.headers).get("x-exomem-cloud-origin")!;
        reply = await signedResponse(proof);
        return reply.clone();
      },
    });
    assert.equal(first.status, 200);
    assert.ok(reply);
    const later = await handleCloudImportRecipientRequest(request(), {
      ...dependencies,
      fetchCell: async () => reply!,
    });
    assert.equal(later.status, 502);
  });

  it("reports a waiting key only when the cell reports that outcome", async () => {
    const request = new Request(url, { headers: { authorization } });
    const waiting = await handleCloudImportRecipientRequest(request, {
      ...dependencies,
      fetchCell: async () => Response.json({ code: "IMPORT_KEY_NOT_READY" }, { status: 404 }),
    });
    assert.equal(waiting.status, 404);
    assert.deepEqual(await waiting.json(), { error: "IMPORT_KEY_NOT_READY" });
    const missingRoute = await handleCloudImportRecipientRequest(request, {
      ...dependencies,
      fetchCell: async () => new Response(null, { status: 404 }),
    });
    assert.equal(missingRoute.status, 502);
  });
});

type StandInCellBehavior =
  | { kind: "ok"; chunks: string[]; chunkDelayMs?: number }
  | { kind: "unauthorized" }
  | { kind: "header-mismatch" }
  | { kind: "redirect"; location: string };

type StandInCell = {
  server: Server;
  port: number;
  requests: Array<{
    method: string | undefined;
    url: string | undefined;
    headers: IncomingMessage["headers"];
    body: string;
  }>;
  close: () => Promise<void>;
};

async function startStandInCell(behavior: StandInCellBehavior): Promise<StandInCell> {
  const requests: StandInCell["requests"] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });
    if (behavior.kind === "unauthorized") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (behavior.kind === "redirect") {
      res.writeHead(307, { location: behavior.location });
      res.end();
      return;
    }
    if (behavior.kind === "header-mismatch") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          error: { code: -32020, message: "Header mismatch" },
        })
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    let index = 0;
    const writeNext = () => {
      if (index >= behavior.chunks.length) {
        res.end();
        return;
      }
      res.write(behavior.chunks[index]);
      index += 1;
      setTimeout(writeNext, behavior.chunkDelayMs ?? 0);
    };
    writeNext();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    server,
    port: address.port,
    requests,
    close: async () => {
      server.close();
      await once(server, "close");
    },
  };
}

function fetchCellAt(port: number): typeof fetch {
  return (input, init) => {
    const original = new URL(String(input));
    const redirected = new URL(`http://127.0.0.1:${port}${original.pathname}`);
    return fetch(redirected, init);
  };
}

function baseDeps(overrides: Partial<CloudGatewayDependencies> = {}): CloudGatewayDependencies {
  return {
    upstream: testUpstream(),
    config: TEST_CONFIG,
    findAccessToken: async () => VALID_ACCESS,
    recordAppUse: async () => undefined,
    takeRateLimit: async () => true,
    // These tests are not about service notices; the real lookup would reach for a database.
    serviceNoticeHeader: async () => null,
    ...overrides,
  };
}

/** The answers to calls, sent just before, that find no slot free during their whole wait. */
async function afterFullWait(t: TestContext, calls: Promise<Response>[]): Promise<Response[]> {
  const expected = cloudCallCounts().waited + calls.length;
  while (cloudCallCounts().waited < expected) await new Promise((next) => setImmediate(next));
  t.mock.timers.tick(GATEWAY_WAIT_MS);
  return Promise.all(calls);
}

function postRequest(input: {
  bearer?: string;
  headers?: Record<string, string>;
  body?: string;
  method?: string;
  /** The public host the request arrived on; server.ts builds the URL from Host. */
  host?: string;
}): Request {
  const headers = new Headers(input.headers ?? {});
  if (input.bearer) headers.set("authorization", `Bearer ${input.bearer}`);
  return new Request(`http://${input.host ?? "gateway.invalid"}/api/exomem/cloud/mcp/v1`, {
    method: input.method ?? "POST",
    headers,
    body: input.body,
  });
}

const CLIENT_BEARER = "a".repeat(43);

// Service-credential fixtures shared by the MCP and discovery describes.
// UUID-shaped ids — the origin proof's schema parses grant and tenant ids as
// UUIDs, so a proof-bearing test cannot reuse the OAuth fixture's plain strings.
const SERVICE_BEARER = `exs_${"b".repeat(43)}`;
const SERVICE_ACCESS: ActiveCloudServiceCredential = {
  ...VALID_ACCESS,
  familyId: "018f2d91-7c42-7000-8000-00000000000a",
  grantId: "018f2d91-7c42-7000-8000-00000000000a",
  tenantId: "018f2d91-7c42-7000-8000-00000000000b",
  clientId: "service:creator-platform",
  client: {
    clientName: "service:creator-platform",
    admissionMode: "service",
    platform: null,
    redirectUris: [],
    cimdHost: null,
    clientContext: "conversation",
  },
  serviceCredential: true,
};

function discoveryRequest(input: {
  bearer?: string;
  headers?: Record<string, string>;
  method?: string;
}): Request {
  const headers = new Headers(input.headers ?? {});
  if (input.bearer) headers.set("authorization", `Bearer ${input.bearer}`);
  return new Request("http://gateway.invalid/.well-known/exomem-cell", {
    method: input.method ?? "GET",
    headers,
  });
}

describe("Exomem Cloud gateway handler", () => {
  beforeEach(() => {
    resetCloudGatewayConcurrencyForTests();
  });

  it("answers GET with 405 without contacting any cell or looking up a token", async () => {
    let tokenLookups = 0;
    const response = await handleCloudMcpRequest(
      new Request("http://gateway.invalid/api/exomem/cloud/mcp/v1", { method: "GET" }),
      baseDeps({
        findAccessToken: async () => {
          tokenLookups += 1;
          return VALID_ACCESS;
        },
      })
    );
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(tokenLookups, 0);
  });

  it("rejects a request that names a tenant or cell selector before touching the token", async () => {
    let tokenLookups = 0;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, headers: { "x-cell-id": "someone-elses-cell" } }),
      baseDeps({
        findAccessToken: async () => {
          tokenLookups += 1;
          return VALID_ACCESS;
        },
      })
    );
    assert.equal(response.status, 400);
    assert.equal(tokenLookups, 0);
  });

  it("answers 401 without a bearer, and refuses an unknown or cross-resource token", async () => {
    const noBearer = await handleCloudMcpRequest(postRequest({}), baseDeps());
    assert.equal(noBearer.status, 401);

    const unknownToken = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER }),
      baseDeps({ findAccessToken: async () => null })
    );
    assert.equal(unknownToken.status, 401);
  });

  // RFC 9728 section 5.1 / MCP authorization: the 401 names the Cloud
  // resource's own metadata, so a client finds the authorization server
  // without probing well-known paths.
  it("challenges a 401 with the Cloud resource metadata and scopes", async () => {
    const expected =
      'Bearer resource_metadata="https://cloud.example.test/.well-known/oauth-protected-resource/api/exomem/cloud/mcp/v1", ' +
      'scope="exomem.read exomem.write offline_access"';
    const noBearer = await handleCloudMcpRequest(postRequest({}), baseDeps());
    assert.equal(noBearer.headers.get("www-authenticate"), expected);
    const unknownToken = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER }),
      baseDeps({ findAccessToken: async () => null })
    );
    assert.equal(unknownToken.headers.get("www-authenticate"), expected);
  });

  // move-cloud-to-evermatter-hosts: an app on the old host that re-runs discovery after a 401
  // must be sent to the old host's metadata, or it would start a new connection elsewhere.
  it("names the metadata of the host the request arrived on", async () => {
    const OLD_HOST_RESOURCE = "https://old.example.test/api/exomem/cloud/mcp/v1";
    const NEW_HOST_RESOURCE = "https://new.example.test/api/exomem/cloud/mcp/v1";
    const config: ExomemCloudConfig = {
      ...TEST_CONFIG,
      mcpUrl: NEW_HOST_RESOURCE,
      acceptedResources: [NEW_HOST_RESOURCE, OLD_HOST_RESOURCE],
    };
    const challenge = async (host: string) =>
      (await handleCloudMcpRequest(postRequest({ host }), baseDeps({ config }))).headers.get(
        "www-authenticate"
      );
    assert.match(
      (await challenge("old.example.test")) ?? "",
      /resource_metadata="https:\/\/old\.example\.test\/\.well-known\//
    );
    assert.match(
      (await challenge("unlisted.example.test")) ?? "",
      /resource_metadata="https:\/\/new\.example\.test\/\.well-known\//
    );
  });

  // Item 4 / task 3.5 (design D2): explicit evidence that the handler asks
  // findCloudOAuthAccessToken (D2's exact-resource lookup) for the
  // configured Cloud resource specifically, never the hosted one. This is
  // confirmatory, not red-first: handleCloudMcpRequest already passed
  // config.mcpUrl as the expected resource from task 3.6 -- the fake below
  // mirrors findCloudOAuthAccessToken's own `token.resource = expectedResource`
  // SQL filter, so a token minted for the hosted resource is correctly
  // invisible at this exact-match lookup, exactly as it would be against the
  // real query.
  it("refuses a token bound to the hosted resource even though its digest is otherwise valid", async () => {
    const HOSTED_RESOURCE = "https://hosted.example.test/api/exomem/mcp/v1";
    const tokensByResource = new Map([[HOSTED_RESOURCE, VALID_ACCESS]]);
    let receivedResources: readonly string[] | undefined;
    let fetchCalls = 0;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER }),
      baseDeps({
        findAccessToken: async (_digest, acceptedResources) => {
          receivedResources = acceptedResources;
          const match = acceptedResources.find((resource) => tokensByResource.has(resource));
          return match ? tokensByResource.get(match)! : null;
        },
        fetchCell: (async () => {
          fetchCalls += 1;
          return new Response("unreachable");
        }) as typeof fetch,
      })
    );
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "ACCESS_TOKEN_INVALID" });
    assert.deepEqual(receivedResources, [TEST_CLOUD_RESOURCE]);
    assert.equal(fetchCalls, 0);
  });

  // An MCP client refreshes its credential on the 401 and its WWW-Authenticate challenge, so the answer to
  // an unresolved bearer is never replaced by a 429 for the network address: a stranger who shared an
  // assistant's network address could otherwise withhold it from every user of that assistant.
  it("answers an unresolved or missing bearer with its 401 and challenge whatever the limiter says, and a resolved one with only its identity limit, before any cell contact", async () => {
    let fetchCalls = 0;
    const unreachableCell = (async () => {
      fetchCalls += 1;
      return new Response("unreachable");
    }) as typeof fetch;

    const buckets: string[] = [];
    const spentLimiter = async (rule: { scope: string }) => {
      buckets.push(rule.scope);
      return false;
    };
    for (const bearer of [CLIENT_BEARER, undefined]) {
      const refused = await handleCloudMcpRequest(
        postRequest({ bearer, headers: { "x-real-ip": "203.0.113.9" } }),
        baseDeps({
          findAccessToken: async () => null,
          takeRateLimit: spentLimiter,
          fetchCell: unreachableCell,
        })
      );
      assert.equal(refused.status, 401);
      assert.ok(refused.headers.get("www-authenticate"), "the challenge that drives a refresh");
    }
    assert.deepEqual(buckets, [], "an unresolved bearer takes nothing from any network address");

    const identityLimited = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, headers: { "x-real-ip": "203.0.113.9" } }),
      baseDeps({ takeRateLimit: spentLimiter, fetchCell: unreachableCell })
    );
    assert.equal(identityLimited.status, 429);
    assert.deepEqual(buckets, ["exomem:mcp:identity"]);
    assert.equal(fetchCalls, 0);
  });

  // Home's server and an assistant's servers call for every owner or user from a few shared network
  // addresses. Every resolved token, first-party or not, takes just its identity limit.
  it("takes only the identity limit for every resolved token", async () => {
    const buckets: string[] = [];
    let identityAllowed = true;
    const takeRateLimit: CloudGatewayDependencies["takeRateLimit"] = async (limit) => {
      buckets.push(limit.scope);
      return limit.scope === "exomem:mcp:identity" && identityAllowed;
    };
    let fetchCalls = 0;
    const fetchCell = (async () => {
      fetchCalls += 1;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const send = (access: ActiveCloudOAuthAccessToken | null) =>
      handleCloudMcpRequest(
        postRequest({
          bearer: CLIENT_BEARER,
          headers: { "x-real-ip": "203.0.113.9" },
          body: "{}",
        }),
        baseDeps({ findAccessToken: async () => access, takeRateLimit, fetchCell })
      );

    assert.equal((await send({ ...VALID_ACCESS, firstParty: true })).status, 200);
    assert.deepEqual(buckets, ["exomem:mcp:identity"]);
    buckets.length = 0;
    assert.equal((await send(VALID_ACCESS)).status, 200, "an assistant's token passes too");
    assert.deepEqual(buckets, ["exomem:mcp:identity"]);
    buckets.length = 0;
    assert.equal((await send(null)).status, 401, "an unknown token gets its 401");
    assert.deepEqual(buckets, []);
    identityAllowed = false;
    assert.equal((await send({ ...VALID_ACCESS, firstParty: true })).status, 429);
    assert.equal((await send(VALID_ACCESS)).status, 429);
    assert.equal(fetchCalls, 2);
  });

  // An assistant's servers call for every one of its users from a few network addresses, so one network
  // address carries many tenants. A single test account never fills a per-network-address bucket, which
  // is how a bucket of 120 a minute passed review: a directory launch is where it refuses real people.
  it("serves many tenants behind one network address, refuses only the tenant that floods, and gives a guesser its 401", async () => {
    resetCloudGatewayConcurrencyForTests();
    const sharedAddress = { "x-real-ip": "203.0.113.9" };
    // One real bucket per rule and key, counted against the rule's own limit.
    const taken = new Map<string, number>();
    const takeRateLimit: CloudGatewayDependencies["takeRateLimit"] = async (rule, key) => {
      const bucket = `${rule.scope}|${key}`;
      const count = (taken.get(bucket) ?? 0) + 1;
      taken.set(bucket, count);
      return count <= rule.limit;
    };
    let caller: ActiveCloudOAuthAccessToken | null = VALID_ACCESS;
    const send = async () => {
      const response = await handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, headers: sharedAddress, body: "{}" }),
        baseDeps({
          findAccessToken: async () => caller,
          takeRateLimit,
          fetchCell: (async () =>
            new Response("{}", {
              status: 200,
              headers: { "content-type": "application/json" },
            })) as typeof fetch,
        })
      );
      await response.text();
      return response.status;
    };

    const tenants = 500;
    for (let tenant = 0; tenant < tenants; tenant += 1) {
      caller = { ...VALID_ACCESS, tenantId: `tenant-${tenant}` };
      assert.equal(await send(), 200, `tenant ${tenant}`);
    }

    // One tenant that floods meets its own limit, while a neighbour on the network address is served.
    caller = { ...VALID_ACCESS, tenantId: "tenant-flood" };
    for (let call = 0; call < EXOMEM_RATE_LIMITS.mcpIdentity.limit; call += 1) {
      assert.equal(await send(), 200);
    }
    assert.equal(await send(), 429, "the flooding tenant is refused");
    caller = { ...VALID_ACCESS, tenantId: "tenant-neighbour" };
    assert.equal(await send(), 200, "a neighbour on the same network address is still served");

    // A guesser behind the same network address always gets its 401 and takes nothing, so it can
    // keep no assistant's user from the 401 that drives a refresh.
    caller = null;
    for (let guess = 0; guess < 1_000; guess += 1) {
      assert.equal(await send(), 401, `guess ${guess}`);
    }
    caller = { ...VALID_ACCESS, tenantId: "tenant-after-guesses" };
    assert.equal(await send(), 200, "a resolved tenant on that network address is still served");
    assert.deepEqual(
      [...new Set([...taken.keys()].map((bucket) => bucket.split("|")[0]))],
      ["exomem:mcp:identity"],
      "only the identity limit is ever taken"
    );
  });

  // Security review finding 2: a cell exposes one fixed non-owner principal
  // and cannot itself enforce a read-only grant, so a token carrying only
  // one of the two scopes must be refused before any cell contact.
  it("refuses a token missing either exomem.read or exomem.write with 403 INSUFFICIENT_SCOPE", async () => {
    for (const scopes of [["exomem.read"], ["exomem.write"], []]) {
      let fetchCalls = 0;
      const response = await handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
        baseDeps({
          findAccessToken: async () => ({ ...VALID_ACCESS, scopes }),
          fetchCell: (async () => {
            fetchCalls += 1;
            return new Response("unreachable");
          }) as typeof fetch,
        })
      );
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: "INSUFFICIENT_SCOPE" });
      assert.equal(fetchCalls, 0);
    }
  });

  // Security review finding 15: migration 0056's CHECK constraint already
  // guarantees this shape for every row this join can return, but the
  // handler must refuse to build a URL or an HMAC from anything else.
  it("refuses a malformed cell_id before it reaches a URL or the cell-bearer HMAC", async () => {
    let fetchCalls = 0;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
      baseDeps({
        findAccessToken: async () => ({ ...VALID_ACCESS, cellId: "../../etc/passwd" }),
        fetchCell: (async () => {
          fetchCalls += 1;
          return new Response("unreachable");
        }) as typeof fetch,
      })
    );
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "CELL_ID_INVALID" });
    assert.equal(fetchCalls, 0);
  });

  // The stored name is data: a value that is not this cell's own must never become a hostname, and
  // the original name is no fallback because it would hide the corrupt value.
  it("refuses a stored namespace that is not the cell's own before it reaches a URL", async () => {
    for (const cellNamespace of [
      `exo-cell-bbbbbbbbbbbbbbbb`,
      `xyz-cell-${TEST_CELL_ID}`,
      `evm-cell-${TEST_CELL_ID}.evil.example.test`,
      "",
    ]) {
      let fetchCalls = 0;
      const response = await handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
        baseDeps({
          findAccessToken: async () => ({ ...VALID_ACCESS, cellNamespace }),
          fetchCell: (async () => {
            fetchCalls += 1;
            return new Response("unreachable");
          }) as typeof fetch,
        })
      );
      assert.equal(response.status, 500, cellNamespace);
      assert.deepEqual(await response.json(), { error: "CELL_NAMESPACE_INVALID" }, cellNamespace);
      assert.equal(fetchCalls, 0, cellNamespace);
    }
  });

  // The same cell can be reached under either name, so each stored row must reach its own namespace.
  it("sends the request to the namespace cellctl stored for the cell, else the original name", async () => {
    const hosts: string[] = [];
    for (const cellNamespace of [null, `evm-cell-${TEST_CELL_ID}`]) {
      await handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
        baseDeps({
          findAccessToken: async () => ({ ...VALID_ACCESS, cellNamespace }),
          fetchCell: (async (input: string | URL) => {
            hosts.push(new URL(String(input)).host);
            return new Response("{}", { status: 200 });
          }) as typeof fetch,
        })
      );
    }
    assert.deepEqual(hosts, [
      `cell.exo-cell-${TEST_CELL_ID}.svc.cluster.local:8765`,
      `cell.evm-cell-${TEST_CELL_ID}.svc.cluster.local:8765`,
    ]);
  });

  it("answers CELL_NOT_READY for a stopped cell without contacting it", async () => {
    let fetchCalls = 0;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER }),
      baseDeps({
        findAccessToken: async () => ({ ...VALID_ACCESS, cellDesiredState: "stopped" }),
        fetchCell: (async () => {
          fetchCalls += 1;
          return new Response("unreachable");
        }) as typeof fetch,
      })
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "CELL_NOT_READY" });
    assert.equal(fetchCalls, 0);
  });

  it("answers CELL_NOT_READY when the cell cannot be reached", async () => {
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER }),
      baseDeps({
        fetchCell: (async () => {
          throw new Error("ECONNREFUSED");
        }) as typeof fetch,
      })
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "CELL_NOT_READY" });
  });

  describe("against a real stand-in cell process", () => {
    for (const method of ["server/discover", "tools/call"] as const) {
      it(`preserves modern ${method} metadata and the body without forwarding client credentials`, async () => {
        const cell = await startStandInCell({ kind: "ok", chunks: ['{"ok":true}'] });
        const metadata = {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "qa-client", version: "1" },
        };
        const params =
          method === "tools/call"
            ? { name: "bootstrap", arguments: { marker: "hello", region: "qa" }, _meta: metadata }
            : { _meta: metadata };
        const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": method,
          cookie: "session=do-not-forward",
          "x-forwarded-for": "203.0.113.9",
          "x-arbitrary": "do-not-forward",
          "mcp-param-": "empty-suffix-is-not-metadata",
        };
        if (method === "tools/call") {
          headers["Mcp-Name"] = "bootstrap";
          headers["Mcp-Param-Marker"] = "=?base64?aGVsbG8=?=";
          headers["mcp-param-region"] = "qa";
        }
        try {
          const response = await handleCloudMcpRequest(
            postRequest({ bearer: CLIENT_BEARER, headers, body }),
            baseDeps({ fetchCell: fetchCellAt(cell.port) })
          );
          assert.equal(response.status, 200);
          await response.text();
          const received = cell.requests[0]!;
          assert.equal(received.headers["mcp-method"], method);
          assert.equal(
            received.headers["mcp-name"],
            method === "tools/call" ? "bootstrap" : undefined
          );
          assert.equal(received.headers["mcp-param-marker"], headers["Mcp-Param-Marker"]);
          assert.equal(received.headers["mcp-param-region"], headers["mcp-param-region"]);
          assert.equal(received.body, body);
          assert.equal(received.headers.authorization, `Bearer ${EXPECTED_CELL_BEARER}`);
          for (const name of ["cookie", "x-forwarded-for", "x-arbitrary", "mcp-param-"]) {
            assert.equal(received.headers[name], undefined, name);
          }
        } finally {
          await cell.close();
        }
      });
    }

    it("records an app's use once a window, without waiting on it, and never Home's own client's or a refused call's", async () => {
      const cell = await startStandInCell({ kind: "ok", chunks: ['{"ok":true}'] });
      const warn = mock.method(console, "warn", () => undefined);
      const recorded: string[] = [];
      // Each answer is read in full, so it frees the identity's concurrency slot.
      const send = async (
        access: ActiveCloudOAuthAccessToken,
        recordAppUse: (grantId: string) => Promise<void>
      ) => {
        const response = await handleCloudMcpRequest(
          postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
          baseDeps({
            findAccessToken: async () => access,
            recordAppUse: (grantId) => {
              recorded.push(grantId);
              return recordAppUse(grantId);
            },
            fetchCell: fetchCellAt(cell.port),
          })
        );
        return `${response.status} ${await response.text()}`;
      };
      try {
        // A record that never settles holds nothing up; one that fails refuses nothing.
        const pending = await send(VALID_ACCESS, () => new Promise(() => undefined));
        const failed = await send({ ...VALID_ACCESS, grantId: "grant-2" }, async () => {
          throw Object.assign(new Error("permission denied"), { code: "42501" });
        });
        const home = await send(
          { ...VALID_ACCESS, grantId: "grant-home", firstParty: true },
          async () => undefined
        );
        // A busy app's next call in the window, and a call the gateway refuses, record nothing.
        const again = await send(VALID_ACCESS, async () => undefined);
        const stopped = await send(
          { ...VALID_ACCESS, grantId: "grant-3", cellDesiredState: "stopped" },
          async () => undefined
        );
        assert.deepEqual(
          [pending, failed, home, again, stopped.split(" ")[0]],
          ['200 {"ok":true}', '200 {"ok":true}', '200 {"ok":true}', '200 {"ok":true}', "503"]
        );
        assert.deepEqual(recorded, ["grant-1", "grant-2"]);
        const logged = warn.mock.calls.map((call) => JSON.stringify(call.arguments));
        assert.ok(
          logged.some(
            (line) =>
              line.includes("exomem_cloud_gateway_app_use_unrecorded") && line.includes("42501")
          )
        );
      } finally {
        warn.mock.restore();
        await cell.close();
      }
    });

    it("preserves encoded names and mismatched metadata for validation by the cell", async () => {
      const cell = await startStandInCell({ kind: "ok", chunks: ['{"ok":true}'] });
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "different" },
      });
      try {
        const response = await handleCloudMcpRequest(
          postRequest({
            bearer: CLIENT_BEARER,
            headers: {
              "mcp-protocol-version": "2026-07-28",
              "mcp-method": "server/discover",
              "mcp-name": "=?base64?SGVsbG8sIOS4lueVjA==?=",
              "mcp-param-marker": "=?base64?IHBhZGRlZCA=?=",
            },
            body,
          }),
          baseDeps({ fetchCell: fetchCellAt(cell.port) })
        );
        await response.text();
        const received = cell.requests[0]!;
        assert.equal(received.headers["mcp-method"], "server/discover");
        assert.equal(received.headers["mcp-name"], "=?base64?SGVsbG8sIOS4lueVjA==?=");
        assert.equal(received.headers["mcp-param-marker"], "=?base64?IHBhZGRlZCA=?=");
        assert.equal(received.body, body);
      } finally {
        await cell.close();
      }
    });

    it("relays a cell's metadata refusal without synthesizing the missing method header", async () => {
      const cell = await startStandInCell({ kind: "header-mismatch" });
      const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "server/discover", params: {} });
      try {
        const response = await handleCloudMcpRequest(
          postRequest({
            bearer: CLIENT_BEARER,
            headers: { "mcp-protocol-version": "2026-07-28" },
            body,
          }),
          baseDeps({ fetchCell: fetchCellAt(cell.port) })
        );
        assert.equal(response.status, 400);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(await response.json(), {
          jsonrpc: "2.0",
          id: 7,
          error: { code: -32020, message: "Header mismatch" },
        });
        assert.equal(cell.requests[0]!.headers["mcp-method"], undefined);
        assert.equal(cell.requests[0]!.headers["mcp-name"], undefined);
        assert.equal(cell.requests[0]!.body, body);
      } finally {
        await cell.close();
      }
    });

    it("forwards only the allowlisted headers, the derived C4 bearer, and x-request-id — never the client's own", async () => {
      const cell = await startStandInCell({ kind: "ok", chunks: ['{"ok":true}'] });
      try {
        const response = await handleCloudMcpRequest(
          postRequest({
            bearer: CLIENT_BEARER,
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              "mcp-session-id": "session-42",
              "mcp-protocol-version": "2025-06-18",
              cookie: "session=leak-me-not",
              "x-forwarded-for": "203.0.113.9",
            },
            body: "{}",
          }),
          baseDeps({ fetchCell: fetchCellAt(cell.port) })
        );
        assert.equal(response.status, 200);
        assert.equal(await response.text(), '{"ok":true}');
        assert.equal(response.headers.get("cache-control"), "private, no-store");

        assert.equal(cell.requests.length, 1);
        const received = cell.requests[0]!.headers;
        assert.equal(received["content-type"], "application/json");
        assert.equal(received["accept"], "application/json");
        assert.equal(received["mcp-session-id"], "session-42");
        assert.equal(received["mcp-protocol-version"], "2025-06-18");
        for (const name of ["mcp-method", "mcp-name", "mcp-param-marker"]) {
          assert.equal(received[name], undefined);
        }
        assert.equal(received["authorization"], `Bearer ${EXPECTED_CELL_BEARER}`);
        assert.ok(
          typeof received["x-request-id"] === "string" && received["x-request-id"]!.length > 0
        );
        // The client's own bearer and cookie must never reach the cell.
        assert.notEqual(received["authorization"], `Bearer ${CLIENT_BEARER}`);
        assert.equal(received["cookie"], undefined);
        assert.equal(received["x-forwarded-for"], undefined);
        // Security review finding 12: always sent upstream as identity,
        // regardless of what the caller sent — the gateway never decodes a
        // compressed cell response.
        assert.equal(received["accept-encoding"], "identity");
      } finally {
        await cell.close();
      }
    });

    // Security review finding 12: the cell's own headers (anything beyond
    // the three allowlisted ones) must never reach the caller, and the
    // gateway's own cache-control always wins over the cell's.
    it("relays only content-type, mcp-session-id and mcp-protocol-version from the cell, dropping everything else", async () => {
      const server = createServer((_req, res) => {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "session-99",
          "mcp-protocol-version": "2025-06-18",
          "cache-control": "public, max-age=3600",
          "set-cookie": "leak=me",
          "x-cell-debug": "internal-detail",
          "x-evermatter-cloud-download-key": "cell-echo",
        });
        res.end('{"ok":true}');
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      try {
        const response = await handleCloudMcpRequest(
          postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
          baseDeps({ fetchCell: fetchCellAt(address.port) })
        );
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "application/json");
        assert.equal(response.headers.get("mcp-session-id"), "session-99");
        assert.equal(response.headers.get("mcp-protocol-version"), "2025-06-18");
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.equal(response.headers.get("set-cookie"), null);
        assert.equal(response.headers.get("x-cell-debug"), null);
        assert.equal(response.headers.get("x-evermatter-cloud-download-key"), null);
      } finally {
        server.close();
        await once(server, "close");
      }
    });

    it("streams the response body rather than buffering it", async () => {
      const cell = await startStandInCell({
        kind: "ok",
        chunks: ["first-chunk", "second-chunk"],
        chunkDelayMs: 60,
      });
      try {
        const response = await handleCloudMcpRequest(
          postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
          baseDeps({ fetchCell: fetchCellAt(cell.port) })
        );
        assert.equal(response.status, 200);
        assert.ok(response.body, "response must carry a readable body stream");
        const reader = response.body!.getReader();
        const started = Date.now();
        const { value: firstValue, done: firstDone } = await reader.read();
        assert.equal(firstDone, false);
        assert.equal(new TextDecoder().decode(firstValue), "first-chunk");
        // The first chunk must arrive well before the stand-in even sends
        // its second, deliberately delayed one — proof this is a live pipe,
        // not a response built after buffering the whole upstream body.
        assert.ok(Date.now() - started < 50, "first chunk should not wait for the second");
        const { value: secondValue } = await reader.read();
        assert.equal(new TextDecoder().decode(secondValue), "second-chunk");
        const { done: finalDone } = await reader.read();
        assert.equal(finalDone, true);
      } finally {
        await cell.close();
      }
    });

    // Security review finding 5: the concurrency slot used to release as
    // soon as `proxyToCell` returned a Response — while its body, the actual
    // relayed stream, was still open. A slow or large in-flight body must
    // still hold the slot.
    it("holds the per-identity concurrency slot until the relayed body actually ends", async () => {
      let releaseUpstreamChunks: (() => void) | undefined;
      const bodyGate = new Promise<void>((resolve) => {
        releaseUpstreamChunks = resolve;
      });
      const makeGatedStream = () =>
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("chunk"));
            await bodyGate;
            controller.close();
          },
        });
      const deps = baseDeps({
        fetchCell: (async () =>
          new Response(makeGatedStream(), {
            status: 200,
            headers: { "content-type": "text/plain" },
          })) as typeof fetch,
      });

      // Saturate this app's four slots. Each call
      // returns as soon as headers arrive — the bodies stay open.
      const inFlight = await Promise.all(
        Array.from({ length: 4 }, () =>
          handleCloudMcpRequest(postRequest({ bearer: CLIENT_BEARER, body: "{}" }), deps)
        )
      );
      for (const response of inFlight) assert.equal(response.status, 200);

      let fifthAnswered = false;
      const fifth = handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
        deps
      ).finally(() => (fifthAnswered = true));
      while (cloudCallCounts().waited < 1) await new Promise((next) => setImmediate(next));
      assert.equal(
        fifthAnswered,
        false,
        "a 5th concurrent call for the same identity must wait while the first four's bodies are still open"
      );

      releaseUpstreamChunks!();
      for (const response of inFlight) {
        const reader = response.body!.getReader();
        while (!(await reader.read()).done) {
          /* drain to completion, which is what actually releases the slot */
        }
      }

      const waited = await fifth;
      assert.equal(waited.status, 200, "slots must be free again once the bodies actually ended");
      await waited.body?.cancel();
    });

    it("shares eight slots across four apps and returns each slot when the reply ends, fails or is cancelled", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
      const deps = baseDeps({
        fetchCell: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                streams.push(controller);
              },
            })
          ),
      });
      const call = (app: number, tenantId = VALID_ACCESS.tenantId) =>
        handleCloudMcpRequest(postRequest({ bearer: CLIENT_BEARER, body: "{}" }), {
          ...deps,
          findAccessToken: async () => ({ ...VALID_ACCESS, tenantId, clientId: `app-${app}` }),
        });
      const open = await Promise.all(Array.from({ length: 8 }, (_, i) => call(i % 4)));
      for (const response of open) assert.equal(response.status, 200);
      const neighbour = await call(0, "another-tenant");
      assert.equal(neighbour.status, 200);
      await neighbour.body!.cancel();
      const [ninth] = await afterFullWait(t, [call(0)]);
      assert.equal(ninth.status, 429);
      assert.equal(ninth.headers.get("retry-after"), "1");
      assert.deepEqual(await ninth.json(), {
        error: "RATE_LIMITED",
        message:
          "The memory is busy with other calls. This call did not run, so you can send it again.",
      });

      streams[0].close();
      await open[0].text();
      streams[1].error(new Error("reply interrupted"));
      await assert.rejects(open[1].text(), /reply interrupted/);
      await open[2].body!.cancel();
      const replacements = await Promise.all([call(0), call(1), call(2)]);
      for (const response of replacements) assert.equal(response.status, 200);
      assert.equal((await afterFullWait(t, [call(3)]))[0].status, 429);
      for (const response of [...open.slice(3), ...replacements]) await response.body!.cancel();
    });

    it("counts every shared route against the same customer and keeps each route's rate limit", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const deps = baseDeps({ fetchCell: async () => new Response(new ReadableStream()) });
      const open = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          handleCloudMcpRequest(postRequest({ bearer: CLIENT_BEARER, body: "{}" }), {
            ...deps,
            findAccessToken: async () => ({
              ...VALID_ACCESS,
              tenantId: EXAMPLE_LOGIN.tenantId,
              clientId: `app-${i}`,
            }),
          })
        )
      );
      for (const response of open) assert.equal(response.status, 200);
      const keys: string[] = [];
      const otherApp = baseDeps({
        config: EXAMPLE_CONFIG,
        findAccessToken: async () => ({ ...EXAMPLE_LOGIN, scopes: VALID_ACCESS.scopes }),
        findLogin: async () => EXAMPLE_LOGIN,
        takeRateLimit: async (_rule, key) => {
          keys.push(key);
          return true;
        },
        findImportServingTarget: async () => undefined,
        fetchCell: async () => assert.fail("a full pool should refuse the call before forwarding"),
      });
      const headers = { authorization: `Bearer ${CLIENT_BEARER}` };
      const get = (path: string) => new Request(`http://gateway.invalid/${path}`, { headers });
      const capsule = await signCloudUploadRoute(EXAMPLE_LOGIN, EXAMPLE_SIGNING_KEY);
      const upload = new Request("http://gateway.invalid/upload", {
        method: "POST",
        headers: {
          authorization: `Bearer exomem-cloud-upload:v1:${Buffer.from(capsule, "ascii").toString("hex")}:${"ab".repeat(32)}`,
        },
      });
      const replies = await afterFullWait(t, [
        handleCloudDiscoveryRequest(get(".well-known/exomem-cell"), otherApp),
        handleCloudDownloadRequest(get("download?path=example.txt"), otherApp),
        handleCloudImportRecipientRequest(
          get("import-recipient?import_id=1d4f6a2e-5b3c-4e7d-8f9a-0b1c2d3e4f5a"),
          otherApp
        ),
        handleCloudUploadRequest(upload, otherApp),
      ]);
      for (const response of replies) {
        assert.equal(response.status, 429);
        assert.equal(response.headers.get("retry-after"), "1");
      }
      const app = `${EXAMPLE_LOGIN.tenantId}:${EXAMPLE_LOGIN.clientId}`;
      // The import recipient's rate counts per customer.
      assert.deepEqual(keys.sort(), [EXAMPLE_LOGIN.tenantId, app, app, app]);
      for (const response of open) await response.body!.cancel();
    });

    it("returns the customer slot during a hold and waits for one again before retrying", async () => {
      const cell = await startStandInCell({ kind: "ok", chunks: [] });
      let attempts = 0;
      const deps = baseDeps({ fetchCell: async () => new Response(new ReadableStream()) });
      const call = (index: number) =>
        handleCloudMcpRequest(postRequest({ bearer: CLIENT_BEARER, body: "{}" }), {
          ...deps,
          findAccessToken: async () => ({ ...VALID_ACCESS, clientId: `other-${index % 2}` }),
        });
      try {
        const held = handleCloudMcpRequest(postRequest({ bearer: CLIENT_BEARER, body: "{}" }), {
          ...deps,
          upstream: testUpstream({
            EXOMEM_CLOUD_HOLD_BUDGET_SECONDS: "10",
            EXOMEM_CLOUD_HOLD_INTERVAL_MS: "500",
          }),
          cellOrigin: () => `http://127.0.0.1:${cell.port}`,
          fetchCell: async () => {
            if (++attempts > 1) return new Response("ok");
            throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
          },
        });
        while (attempts < 1) await new Promise((next) => setTimeout(next, 5));
        const open = await Promise.all(Array.from({ length: 8 }, (_, i) => call(i)));
        for (const response of open) assert.equal(response.status, 200);
        while (cloudCallCounts().waited < 1) await new Promise((next) => setTimeout(next, 5));
        assert.equal(attempts, 1, "the held call waits while its customer's slots are taken");
        for (const response of open) await response.body!.cancel();
        const answer = await held;
        assert.equal(answer.status, 200);
        assert.equal(await answer.text(), "ok");
        const next = await call(0);
        assert.equal(next.status, 200);
        await next.body!.cancel();
      } finally {
        await cell.close();
      }
    });

    it("answers CELL_AUTH_MISMATCH on a cell 401 and never relays its body", async () => {
      const cell = await startStandInCell({ kind: "unauthorized" });
      try {
        const response = await handleCloudMcpRequest(
          postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
          baseDeps({ fetchCell: fetchCellAt(cell.port) })
        );
        assert.equal(response.status, 502);
        assert.deepEqual(await response.json(), { error: "CELL_AUTH_MISMATCH" });
      } finally {
        await cell.close();
      }
    });

    it("never follows a cell's redirect with the cell's bearer and proof", async () => {
      const elsewhere = await startStandInCell({ kind: "ok", chunks: ["{}"] });
      const cell = await startStandInCell({
        kind: "redirect",
        location: `http://127.0.0.1:${elsewhere.port}/mcp`,
      });
      try {
        const response = await handleCloudMcpRequest(
          postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
          baseDeps({ fetchCell: fetchCellAt(cell.port) })
        );
        assert.equal(response.status, 502);
        assert.deepEqual(await response.json(), { error: "CELL_ANSWER_INVALID" });
        assert.equal(elsewhere.requests.length, 0, "the redirect target received the request");
      } finally {
        await cell.close();
        await elsewhere.close();
      }
    });

    // The cell picks a level for the client's context and names its activity
    // from these headers, so the values must come from the stored client.
    for (const { label, client, name, context } of [
      {
        label: "a loopback-only client as coding",
        client: {
          clientName: "Example CLI",
          admissionMode: "pinned",
          platform: null,
          cimdHost: null,
          clientContext: "coding" as const,
          redirectUris: ["http://127.0.0.1/callback", "http://localhost/callback"],
        },
        name: "Example CLI",
        context: "coding",
      },
      {
        label: "a web client as conversation",
        client: VALID_ACCESS.client,
        name: "Claude",
        context: "conversation",
      },
      {
        label: "a client whose name a header cannot carry by its redirect host",
        client: {
          clientName: "Notes ✨",
          admissionMode: "generic",
          platform: null,
          cimdHost: null,
          clientContext: "conversation" as const,
          redirectUris: ["https://notes.example.test/callback", "http://127.0.0.1/callback"],
        },
        name: "notes.example.test",
        context: "conversation",
      },
    ]) {
      it(`names ${label} to the cell`, async () => {
        const cell = await startStandInCell({ kind: "ok", chunks: ["{}"] });
        try {
          const response = await handleCloudMcpRequest(
            postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
            baseDeps({
              findAccessToken: async () => ({ ...VALID_ACCESS, client }),
              fetchCell: fetchCellAt(cell.port),
            })
          );
          assert.equal(response.status, 200);
          const received = cell.requests[0]!.headers;
          assert.equal(received["x-exomem-oauth-client"], name);
          assert.equal(received["x-exomem-client-context"], context);
          assert.equal(received["x-exomem-app-id"], VALID_ACCESS.grantId);
        } finally {
          await cell.close();
        }
      });
    }

    it("never lets a caller's copy of a client header reach the cell", async () => {
      const cell = await startStandInCell({ kind: "ok", chunks: ["{}"] });
      const savedIngressHeader = process.env.EXOMEM_GATEWAY_TRUSTED_INGRESS_SOURCE_HEADER;
      try {
        for (const header of [
          "x-exomem-oauth-client",
          "x-exomem-client-context",
          "x-exomem-app-id",
          "x-exomem-app-origin",
          "x-evermatter-oauth-client",
          "x-evermatter-app-id",
        ]) {
          const refused = await handleCloudMcpRequest(
            postRequest({ bearer: CLIENT_BEARER, headers: { [header]: "coding" }, body: "{}" }),
            baseDeps({ fetchCell: fetchCellAt(cell.port) })
          );
          assert.equal(refused.status, 400);
          assert.deepEqual(await refused.json(), { error: "HOSTED_SELECTOR_REJECTED" });
        }
        assert.equal(cell.requests.length, 0);

        // Even a copy that passes the selector check (here, by an ingress
        // header configured with the same name) is replaced, not forwarded.
        process.env.EXOMEM_GATEWAY_TRUSTED_INGRESS_SOURCE_HEADER = "x-exomem-client-context";
        const passed = await handleCloudMcpRequest(
          postRequest({
            bearer: CLIENT_BEARER,
            headers: { "x-exomem-client-context": "coding" },
            body: "{}",
          }),
          baseDeps({ fetchCell: fetchCellAt(cell.port) })
        );
        assert.equal(passed.status, 200);
        assert.equal(cell.requests[0]!.headers["x-exomem-client-context"], "conversation");
      } finally {
        if (savedIngressHeader === undefined) {
          delete process.env.EXOMEM_GATEWAY_TRUSTED_INGRESS_SOURCE_HEADER;
        } else {
          process.env.EXOMEM_GATEWAY_TRUSTED_INGRESS_SOURCE_HEADER = savedIngressHeader;
        }
        await cell.close();
      }
    });

    it("tells the cell the configured app origin for the links its replies carry", async () => {
      const cell = await startStandInCell({ kind: "ok", chunks: ["{}"] });
      const saved = {
        EXOMEM_PUBLIC_BASE_URL: process.env.EXOMEM_PUBLIC_BASE_URL,
        EXOMEM_SITE_ORIGIN: process.env.EXOMEM_SITE_ORIGIN,
        EVERMATTER_SITE_ORIGIN: process.env.EVERMATTER_SITE_ORIGIN,
      };
      // The product site takes the link origin while it serves; the gateway reads its
      // renamed setting (env-aliases), so EXOMEM_SITE_ORIGIN is the name set here.
      process.env.EXOMEM_PUBLIC_BASE_URL = "https://app.example.test";
      process.env.EXOMEM_SITE_ORIGIN = "https://evermatter.example.test";
      delete process.env.EVERMATTER_SITE_ORIGIN;
      try {
        const response = await handleCloudMcpRequest(
          postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
          baseDeps({ fetchCell: fetchCellAt(cell.port) })
        );
        assert.equal(response.status, 200);
        assert.equal(
          cell.requests[0]!.headers["x-exomem-app-origin"],
          "https://evermatter.example.test"
        );
      } finally {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        await cell.close();
      }
    });

    it("stamps its internal headers under both spellings with equal values for the cell", async () => {
      const { privateKey } = generateKeyPairSync("ed25519");
      const cell = await startStandInCell({ kind: "ok", chunks: ["{}"] });
      try {
        const response = await handleCloudMcpRequest(
          postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
          baseDeps({
            config: {
              ...TEST_CONFIG,
              artifactSigningKey: privateKey,
              uploadCells: new Set([TEST_CELL_ID]),
            },
            // The origin proof's schema parses the ids as UUIDs, so the OAuth
            // fixture's plain strings would leave the proofs unsigned.
            findAccessToken: async () => ({
              ...VALID_ACCESS,
              familyId: SERVICE_ACCESS.familyId,
              grantId: SERVICE_ACCESS.grantId,
              tenantId: SERVICE_ACCESS.tenantId,
            }),
            fetchCell: fetchCellAt(cell.port),
          })
        );
        assert.equal(response.status, 200);
        const received = cell.requests[0]!.headers;
        // Old-release cells read only `x-exomem-*`: every stamped name goes
        // with an equal x-evermatter- twin.
        const stamped = Object.keys(received)
          .filter((name) => name.startsWith("x-exomem-"))
          .sort();
        assert.deepEqual(stamped, [
          "x-exomem-app-id",
          "x-exomem-app-origin",
          "x-exomem-client-context",
          "x-exomem-cloud-origin",
          "x-exomem-cloud-upload-route",
          "x-exomem-oauth-client",
        ]);
        for (const name of stamped) {
          const twin = `x-evermatter-${name.slice("x-exomem-".length)}`;
          assert.equal(received[twin], received[name], `${name} and ${twin} differ`);
        }
      } finally {
        await cell.close();
      }
    });

    it("proxies a read_only cell too, and DELETE alongside POST", async () => {
      const cell = await startStandInCell({ kind: "ok", chunks: ["ok"] });
      try {
        const response = await handleCloudMcpRequest(
          postRequest({ bearer: CLIENT_BEARER, method: "DELETE" }),
          baseDeps({
            findAccessToken: async () => ({ ...VALID_ACCESS, cellDesiredState: "read_only" }),
            fetchCell: fetchCellAt(cell.port),
          })
        );
        assert.equal(response.status, 200);
        assert.equal(cell.requests[0]!.method, "DELETE");
      } finally {
        await cell.close();
      }
    });

    it("keeps two tenants' interleaved requests, cell bearers, answers and logs apart", async () => {
      const tenants = [
        { sentinel: "SENTINEL-ALPHA", bearer: "x".repeat(43), cellId: "aaaaaaaaaaaaaaaa" },
        { sentinel: "SENTINEL-BRAVO", bearer: "y".repeat(43), cellId: "bbbbbbbbbbbbbbbb" },
      ];
      const cells = new Map<string, StandInCell>();
      const logged: string[] = [];
      const consoles = (["warn", "error", "info", "log"] as const).map((level) =>
        mock.method(console, level, (...args: unknown[]) => logged.push(JSON.stringify(args)))
      );
      const recorded: string[] = [];
      // One set of dependencies serves both tenants, as the running gateway's does.
      const deps = baseDeps({
        findAccessToken: async (digest) => {
          const t = tenants.find((x) =>
            createHash("sha256").update(x.bearer).digest().equals(digest)
          );
          if (!t) return null;
          return {
            ...VALID_ACCESS,
            tenantId: `tenant-${t.sentinel}`,
            grantId: `grant-${t.sentinel}`,
            cellId: t.cellId,
          };
        },
        // A failed record logs a line; its error text names the grant, so the tenant.
        recordAppUse: async (grantId) => {
          recorded.push(grantId);
          throw Object.assign(new Error(grantId), { code: "42501" });
        },
        cellOrigin: (cellId) => `http://127.0.0.1:${cells.get(cellId)!.port}`,
      });
      const bodyOf = (sentinel: string, n: number) => `{"note":"${sentinel}-${n}"}`;
      try {
        // Each cell answers with its own tenant's sentinel, slowly enough that all six calls overlap.
        for (const { sentinel, cellId } of tenants) {
          const chunks = ['{"answer":"', `${sentinel}"}`];
          cells.set(cellId, await startStandInCell({ kind: "ok", chunks, chunkDelayMs: 20 }));
        }
        await Promise.all(
          [1, 2, 3].flatMap((n) =>
            tenants.map(async ({ sentinel, bearer }) => {
              const response = await handleCloudMcpRequest(
                postRequest({ bearer, body: bodyOf(sentinel, n) }),
                deps
              );
              assert.equal(response.status, 200);
              assert.equal(await response.text(), `{"answer":"${sentinel}"}`);
            })
          )
        );
        for (const { sentinel, cellId } of tenants) {
          const other = tenants.find((t) => t.cellId !== cellId)!;
          const received = cells.get(cellId)!.requests;
          assert.deepEqual(
            received.map((r) => r.body).sort(),
            [1, 2, 3].map((n) => bodyOf(sentinel, n))
          );
          // Contract C4, written out here so a bug in deriveCloudCellBearer cannot excuse itself.
          const bearer = createHmac("sha256", TEST_TOKEN_KEY)
            .update(`exomem-cloud-cell-token-v1:${cellId}`)
            .digest("base64url");
          for (const request of received) {
            assert.equal(request.headers.authorization, `Bearer ${bearer}`);
            assert.ok(
              !JSON.stringify(request).includes(other.sentinel),
              "a cell saw the other tenant"
            );
          }
        }
        const [alphaAuth, bravoAuth] = tenants.map(
          ({ cellId }) => cells.get(cellId)!.requests[0]!.headers.authorization
        );
        assert.notEqual(alphaAuth, bravoAuth, "both cells were given one bearer");
        // Three calls per tenant fall in one app-use window, so each grant records once.
        assert.deepEqual(
          recorded.sort(),
          tenants.map((t) => `grant-${t.sentinel}`)
        );
        assert.ok(
          logged.some((line) => line.includes("exomem_cloud_gateway_app_use_unrecorded")),
          "the failed records must log"
        );
        assert.ok(
          !logged.some((line) => tenants.some((t) => line.includes(t.sentinel))),
          "a log line named a tenant"
        );
      } finally {
        for (const muted of consoles) muted.mock.restore();
        await Promise.all([...cells.values()].map((cell) => cell.close()));
      }
    });
  });
});

describe("Cloud artifact fetch authority", () => {
  beforeEach(() => resetCloudGatewayConcurrencyForTests());
  const FILE_CALL_BODY = JSON.stringify({
    method: "tools/call",
    params: {
      name: "save_evidence",
      arguments: {
        scope: "sample",
        category: "review",
        files: [{ file_id: "synthetic-file", download_url: "https://files.example.test/proof" }],
      },
    },
  });
  it("binds a signed grant to the authenticated cell and exact files, preserving the MCP body", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const file = {
      file_id: " \u0085synthetic-file\u001c ",
      download_url: "https://files.example.test/proof?handle=synthetic",
      file_name: "proof.bin",
      client_only_metadata: "ignored by the public file schema",
    };
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "save_evidence",
        arguments: { scope: "sample", category: "review", files: [file] },
      },
    });
    let forwarded: RequestInit | undefined;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body, headers: { "content-type": "application/json" } }),
      baseDeps({
        config: {
          ...TEST_CONFIG,
          artifactSigningKey: privateKey,
          artifactCells: new Set([TEST_CELL_ID]),
        },
        fetchCell: async (_url, init) => {
          forwarded = init;
          return new Response("ok");
        },
      })
    );
    assert.equal(await response.text(), "ok");
    const grant = new Headers(forwarded!.headers).get("x-exomem-artifact-grant");
    assert.ok(grant, "authenticated file calls need internal fetch authority");
    const [header, payload, signature] = grant.split(".");
    assert.equal(
      verify(
        null,
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature!, "base64url")
      ),
      true
    );
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
    assert.equal(claims.sub, TEST_CELL_ID);
    assert.equal(claims.op, "save_evidence");
    assert.deepEqual(claims.handles, [
      createHash("sha256")
        .update(JSON.stringify(["synthetic-file", file.download_url, null, file.file_name]))
        .digest("hex"),
    ]);
    assert.equal(claims.max_bytes, 100 * 1024 * 1024);
    assert.equal(claims.max_files, 8);
    assert.ok(claims.exp * 1000 - claims.issued_ms <= 60000);
    assert.equal(JSON.stringify(claims).includes(file.download_url), false);
    assert.equal(await new Response(forwarded!.body).text(), body);
  });

  it("does not trust a forged private header or MCP operation header", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const config = {
      ...TEST_CONFIG,
      artifactSigningKey: privateKey,
      artifactCells: new Set([TEST_CELL_ID]),
    };
    let calls = 0;
    let grant: string | null = null;
    const deps = baseDeps({
      config,
      fetchCell: async (_url, init) => {
        calls += 1;
        grant = new Headers(init!.headers).get("x-exomem-artifact-grant");
        return new Response("ok");
      },
    });
    const forged = await handleCloudMcpRequest(
      postRequest({
        bearer: CLIENT_BEARER,
        body: "{}",
        headers: { "x-exomem-artifact-grant": "forged" },
      }),
      deps
    );
    assert.equal(forged.status, 400);
    assert.equal(calls, 0);
    const ordinary = await handleCloudMcpRequest(
      postRequest({
        bearer: CLIENT_BEARER,
        body: JSON.stringify({
          method: "tools/call",
          params: {
            name: "ask_memory",
            arguments: {
              files: [{ file_id: "file", download_url: "https://files.example.test/file" }],
            },
          },
        }),
        headers: { "mcp-name": "save_evidence" },
      }),
      deps
    );
    assert.equal(await ordinary.text(), "ok");
    assert.equal(grant, null);
  });

  it("signs a file call for an unlisted cell when the all-cells switch is on", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    let grant: string | null = null;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: FILE_CALL_BODY }),
      baseDeps({
        config: {
          ...TEST_CONFIG,
          artifactSigningKey: privateKey,
          artifactCells: new Set(),
          artifactAllCells: true,
        },
        fetchCell: async (_url, init) => {
          grant = new Headers(init!.headers).get("x-exomem-artifact-grant");
          return new Response("ok");
        },
      })
    );
    assert.equal(await response.text(), "ok");
    assert.ok(grant, "the switch selects a cell that the list does not name");
    // The grant binds the authenticated cell, not a cell the switch names.
    const [, payload] = (grant as string).split(".");
    assert.equal(JSON.parse(Buffer.from(payload!, "base64url").toString()).sub, TEST_CELL_ID);
  });

  it("leaves unselected accounts on their existing streaming path", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const body = "ordinary account's unchanged request";
    let received = "";
    let grant: string | null = null;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body }),
      baseDeps({
        config: { ...TEST_CONFIG, artifactSigningKey: privateKey, artifactCells: new Set() },
        fetchCell: async (_url, init) => {
          grant = new Headers(init!.headers).get("x-exomem-artifact-grant");
          received = await new Response(init!.body).text();
          return new Response("ok");
        },
      })
    );
    assert.equal(await response.text(), "ok");
    assert.equal(received, body);
    assert.equal(grant, null);
  });

  it("releases admission after an interrupted selected request read", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    let calls = 0;
    const deps = baseDeps({
      config: {
        ...TEST_CONFIG,
        artifactSigningKey: privateKey,
        artifactCells: new Set([TEST_CELL_ID]),
      },
      fetchCell: async () => {
        calls += 1;
        return new Response("ok");
      },
    });
    const abort = new AbortController();
    const slow = new Request("http://gateway.invalid/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${CLIENT_BEARER}` },
      body: new ReadableStream({ start() {} }),
      signal: abort.signal,
      duplex: "half",
    } as RequestInit);
    const pending = handleCloudMcpRequest(slow, deps);
    abort.abort();
    assert.equal((await pending).status, 408);
    assert.equal(calls, 0);
    const after = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
      deps
    );
    assert.equal(await after.text(), "ok");
  });

  it("preserves large ordinary saves without granting incomplete inspected calls", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const body = JSON.stringify({
      method: "tools/call",
      params: { name: "save_source", arguments: { content: "x".repeat(1024 * 1024 + 1) } },
    });
    const variants: Record<string, string>[] = [
      {},
      { "content-length": String(Buffer.byteLength(body)) },
    ];
    for (const headers of variants) {
      let received = "";
      let grant: string | null = null;
      const response = await handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, body, headers }),
        baseDeps({
          config: {
            ...TEST_CONFIG,
            artifactSigningKey: privateKey,
            artifactCells: new Set([TEST_CELL_ID]),
          },
          fetchCell: async (_url, init) => {
            grant = new Headers(init!.headers).get("x-exomem-artifact-grant");
            received = await new Response(init!.body).text();
            return new Response("ok");
          },
        })
      );
      assert.equal(await response.text(), "ok");
      assert.equal(received, body);
      assert.equal(grant, null);
    }
  });

  it("requires a usable signer once artifact transport is on, without echoing a bad key", () => {
    const env = {
      EXOMEM_CLOUD_MCP_URL: TEST_CONFIG.mcpUrl,
      EXOMEM_CLOUD_MCP_PATH: TEST_CONFIG.mcpPath,
      EXOMEM_CLOUD_CELL_TOKEN_KEY: TEST_TOKEN_KEY.toString("hex"),
    };
    assert.equal(loadExomemCloudConfig(env).artifactSigningKey, undefined);
    const enabled = {
      ...env,
      EXOMEM_CLOUD_ARTIFACT_TRANSPORT_ENABLED: "true",
      EXOMEM_CLOUD_ARTIFACT_CELL_IDS: JSON.stringify([TEST_CELL_ID]),
    };
    assert.throws(() => loadExomemCloudConfig(enabled), /EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY/);
    const { privateKey } = generateKeyPairSync("ed25519");
    const configured = {
      ...enabled,
      EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY: privateKey
        .export({ type: "pkcs8", format: "pem" })
        .toString(),
    };
    assert.equal(loadExomemCloudConfig(configured).artifactCells?.has(TEST_CELL_ID), true);
    assert.throws(
      () =>
        loadExomemCloudConfig({ ...configured, EXOMEM_CLOUD_ARTIFACT_CELL_IDS: '["not-a-cell"]' }),
      /EXOMEM_CLOUD_ARTIFACT_CELL_IDS/
    );
    const invalidKey = "invalid-private-material";
    try {
      loadExomemCloudConfig({ ...configured, EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY: invalidKey });
      assert.fail("invalid key accepted");
    } catch (error) {
      assert.equal(String(error).includes(invalidKey), false);
    }
  });

  it("reads only the exact value true as the all-cells switch and any other value as off", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const configured = {
      EXOMEM_CLOUD_MCP_URL: TEST_CONFIG.mcpUrl,
      EXOMEM_CLOUD_MCP_PATH: TEST_CONFIG.mcpPath,
      EXOMEM_CLOUD_CELL_TOKEN_KEY: TEST_TOKEN_KEY.toString("hex"),
      EXOMEM_CLOUD_ARTIFACT_TRANSPORT_ENABLED: "true",
      EXOMEM_CLOUD_ARTIFACT_CELL_IDS: JSON.stringify(["bbbbbbbbbbbbbbbb"]),
      EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY: privateKey
        .export({ type: "pkcs8", format: "pem" })
        .toString(),
    };
    assert.equal(
      loadExomemCloudConfig({ ...configured, EXOMEM_CLOUD_ARTIFACT_ALL_CELLS: "true" })
        .artifactAllCells,
      true
    );
    // The gateway loads its configuration on every request while its readiness
    // check never loads it, so a throw here would pass a rollout and then fail
    // every request. A value other than "true" must therefore read as off.
    const misspelled = loadExomemCloudConfig({
      ...configured,
      EXOMEM_CLOUD_ARTIFACT_ALL_CELLS: "True",
    });
    assert.equal(misspelled.artifactAllCells, false);
    let grant: string | null = null;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: FILE_CALL_BODY }),
      baseDeps({
        config: misspelled,
        fetchCell: async (_url, init) => {
          grant = new Headers(init!.headers).get("x-exomem-artifact-grant");
          return new Response("ok");
        },
      })
    );
    assert.equal(await response.text(), "ok");
    assert.equal(grant, null);
  });

  it("does nothing more for a caller who left, and keeps the slot until its lookup has ended", async () => {
    const caller = () => {
      const left = new AbortController();
      const sent = new Request(postRequest({ bearer: CLIENT_BEARER, body: "{}" }), {
        signal: left.signal,
      });
      return { left, sent };
    };

    const during = caller();
    const lookup = Promise.withResolvers<typeof VALID_ACCESS>();
    const admission = handleCloudMcpRequest(
      during.sent,
      baseDeps({
        findAccessToken: () => lookup.promise,
        takeRateLimit: async (_policy, key) => {
          assert.notEqual(key, `${VALID_ACCESS.tenantId}:${VALID_ACCESS.clientId}`);
          return true;
        },
      })
    );
    during.left.abort();
    lookup.resolve(VALID_ACCESS);
    assert.equal((await admission).status, 408);

    // Four calls per app: each leaves while the gateway waits with its slot.
    const notice = Promise.withResolvers<null>();
    const pendings: Promise<Response>[] = [];
    for (let call = 0; call < 4; call += 1) {
      const { left, sent } = caller();
      const waiting = Promise.withResolvers<void>();
      pendings.push(
        handleCloudMcpRequest(
          sent,
          baseDeps({
            serviceNoticeHeader: () => {
              waiting.resolve();
              return notice.promise;
            },
            fetchCell: async () => assert.fail("a caller who left reaches no cell"),
          })
        )
      );
      await waiting.promise;
      left.abort();
    }
    const next = handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
      baseDeps({ fetchCell: async () => new Response("served") })
    );
    while (cloudCallCounts().waited < 1) await new Promise((turn) => setImmediate(turn));
    notice.resolve(null);
    for (const pending of pendings) {
      const answer = await pending;
      assert.equal(answer.status, 408);
      // The server drops the answer of a caller who left, and the slot returns with it.
      await answer.body!.cancel();
    }
    assert.equal(await (await next).text(), "served");
  });

  it("passes a slow request through once without losing its outstanding read", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const { privateKey } = generateKeyPairSync("ed25519");
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
    });
    source.enqueue(new TextEncoder().encode("prefix-"));
    const request = new Request("http://gateway.invalid/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${CLIENT_BEARER}` },
      body: stream,
      duplex: "half",
    } as RequestInit);
    let received = "";
    let grant: string | null = null;
    const pending = handleCloudMcpRequest(
      request,
      baseDeps({
        config: {
          ...TEST_CONFIG,
          artifactSigningKey: privateKey,
          artifactCells: new Set([TEST_CELL_ID]),
        },
        fetchCell: async (_url, init) => {
          grant = new Headers(init!.headers).get("x-exomem-artifact-grant");
          received = await new Response(init!.body).text();
          return new Response("ok");
        },
      })
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    context.mock.timers.tick(5001);
    source.enqueue(new TextEncoder().encode("tail"));
    source.close();
    assert.equal(await (await pending).text(), "ok");
    assert.equal(received, "prefix-tail");
    assert.equal(grant, null);
  });
});

describe("Cloud source connection header", () => {
  beforeEach(() => resetCloudGatewayConcurrencyForTests());
  const IDENTIFIER = "c".repeat(43);
  const REFRESH = {
    operation: "records.refresh_source",
    arguments: { connection: { provider: "listenbrainz" }, schedule: {} },
  };

  /** Sends one body through the gateway; returns the header the cell receives and the lookups. */
  async function forwarded(
    body: string,
    find: (tenantId: string) => Promise<string | null> = async () => IDENTIFIER
  ): Promise<{ header: string | null; renamed: string | null; lookups: string[] }> {
    const lookups: string[] = [];
    let headers = new Headers();
    let received = "";
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body }),
      baseDeps({
        findSourceConnection: async (tenantId) => {
          lookups.push(tenantId);
          return find(tenantId);
        },
        fetchCell: async (_url, init) => {
          headers = new Headers(init!.headers);
          received = await new Response(init!.body).text();
          return new Response("ok");
        },
      })
    );
    assert.equal(await response.text(), "ok");
    assert.equal(received, body, "the cell gets the caller's bytes");
    return {
      header: headers.get("x-exomem-source-connection"),
      renamed: headers.get("x-evermatter-source-connection"),
      lookups,
    };
  }
  const call = (name: string, args: unknown) =>
    JSON.stringify({ method: "tools/call", params: { name, arguments: args } });

  it("names the signed-in tenant's live connection on a source refresh", async () => {
    assert.deepEqual(await forwarded(call("manage_memory", REFRESH)), {
      header: `v1.${IDENTIFIER}`,
      renamed: `v1.${IDENTIFIER}`,
      lookups: [VALID_ACCESS.tenantId],
    });
  });

  it("reads the operation when its own arguments are JSON text", async () => {
    const text = { ...REFRESH, arguments: JSON.stringify(REFRESH.arguments) };
    assert.equal((await forwarded(call("manage_memory", text))).header, `v1.${IDENTIFIER}`);
  });

  it("makes no lookup and sends no header for any other call", async () => {
    const others = [
      call("manage_memory", { ...REFRESH, operation: "records.deliver_list" }),
      call("save_source", REFRESH),
      call("manage_memory", "records.refresh_source"),
      JSON.stringify({ method: "tools/list", params: { name: "manage_memory" } }),
      "not json, but it says records.refresh_source",
    ];
    for (const body of others) {
      assert.deepEqual(await forwarded(body), { header: null, renamed: null, lookups: [] }, body);
    }
  });

  it("sends no header when the operation's name is escaped, so the cell says it could not check", async () => {
    const escaped = call("manage_memory", REFRESH).replace(
      "refresh_source",
      "refresh\\u005fsource"
    );
    assert.equal(JSON.parse(escaped).params.arguments.operation, REFRESH.operation);
    assert.deepEqual(await forwarded(escaped), { header: null, renamed: null, lookups: [] });
  });

  it("says none for a person without a live connection", async () => {
    const { header } = await forwarded(call("manage_memory", REFRESH), async () => null);
    assert.equal(header, "none");
  });

  it("says unknown, never none, when the lookup fails, and logs nothing about it", async (t) => {
    const warn = t.mock.method(console, "warn", () => undefined);
    const { header } = await forwarded(call("manage_memory", REFRESH), async () => {
      throw new Error("private detail of the row");
    });
    assert.equal(header, "unknown");
    const logged = JSON.stringify(warn.mock.calls.map((entry) => entry.arguments));
    assert.match(logged, /exomem_cloud_gateway_source_connection_unknown/);
    assert.doesNotMatch(logged, /private detail/);
  });

  it("refuses a caller that sends the header itself, before any lookup or cell", async () => {
    for (const name of ["x-exomem-source-connection", "x-evermatter-source-connection"]) {
      const response = await handleCloudMcpRequest(
        postRequest({
          bearer: CLIENT_BEARER,
          headers: { [name]: `v1.${IDENTIFIER}` },
          body: call("manage_memory", REFRESH),
        }),
        baseDeps({
          findSourceConnection: async () => assert.fail("the lookup was reached"),
          fetchCell: async () => assert.fail("a cell was reached"),
        })
      );
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "HOSTED_SELECTOR_REJECTED" });
    }
  });
});

describe("Cloud acquire grant", () => {
  beforeEach(() => resetCloudGatewayConcurrencyForTests());
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const SELECTED = {
    ...TEST_CONFIG,
    artifactSigningKey: privateKey,
    artifactCells: new Set([TEST_CELL_ID]),
  };

  /** Sends one tools/call through the gateway; returns the grant header the cell receives. */
  async function forwardedGrant(
    name: string,
    args: Record<string, unknown>,
    config: ExomemCloudConfig = SELECTED
  ): Promise<string | null> {
    let grant: string | null = null;
    const response = await handleCloudMcpRequest(
      postRequest({
        bearer: CLIENT_BEARER,
        body: JSON.stringify({ method: "tools/call", params: { name, arguments: args } }),
      }),
      baseDeps({
        config,
        soundiizOffered: () => true,
        soundiizIsOn: async () => true,
        fetchCell: async (_url, init) => {
          grant = new Headers(init!.headers).get("x-exomem-artifact-grant");
          return new Response("ok");
        },
      })
    );
    assert.equal(await response.text(), "ok");
    return grant;
  }

  function claimsOf(grant: string): Record<string, unknown> {
    const [header, payload, signature] = grant.split(".");
    assert.equal(
      verify(
        null,
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature!, "base64url")
      ),
      true,
      "the gateway key signs the grant"
    );
    return JSON.parse(Buffer.from(payload!, "base64url").toString());
  }

  // Spaces and a fragment: the grant carries the exact string, never a parsed or trimmed URL.
  const LINK = "https://Example.test/a b?x=1#frag";

  it("signs an acquire grant with exactly the spec's claims for a link alone", async () => {
    const grant = await forwardedGrant("save_source", {
      title: "A page",
      url: LINK,
      source_kind: "article",
      tags: ["reading"],
      sensitivity: "private",
    });
    assert.ok(grant, "the cell needs the grant to fetch the link");
    const { jti, issued_ms, exp, ...rest } = claimsOf(grant);
    assert.deepEqual(rest, {
      v: 1,
      aud: "exomem-artifact-broker",
      sub: TEST_CELL_ID,
      op: "acquire",
      // Computed here from the UTF-8 bytes, not by the gateway's own code path.
      url_sha256: createHash("sha256").update(Buffer.from(LINK, "utf8")).digest("hex"),
      max_bytes: 200 * 1024 * 1024,
    });
    assert.match(String(jti), /^[0-9a-f-]{36}$/);
    assert.equal(typeof issued_ms, "number");
    assert.equal(typeof exp, "number");
  });

  // The digests in the contract come from another implementation, and the broker's tests read the same file.
  const LISTS = JSON.parse(
    readFileSync(resolve(process.cwd(), "contracts/cloud-list-delivery-grant-v1.json"), "utf8")
  ) as { name: string; arguments: Record<string, unknown>; list_sha256: string }[];

  for (const { name, arguments: list, list_sha256 } of LISTS) {
    it(`signs a one-minute grant for exactly the list that a call delivers: ${name}`, async () => {
      for (const grant of [
        await forwardedGrant("manage_memory", {
          operation: "records.deliver_list",
          arguments: list,
        }),
        await forwardedGrant("manage_memory", {
          operation: "records.deliver_list",
          arguments: JSON.stringify(list),
        }),
      ]) {
        const { jti, issued_ms, exp, ...rest } = claimsOf(grant!);
        assert.deepEqual(rest, {
          v: 1,
          aud: "exomem-artifact-broker",
          sub: TEST_CELL_ID,
          op: "deliver_list",
          list_sha256,
        });
        assert.match(String(jti), /^[0-9a-f-]{36}$/);
        const window = Number(exp) * 1000 - Number(issued_ms);
        assert.ok(window > 59_000 && window <= 60_000, String(window));
      }
    });
  }

  it("reads an argument of another operation as absent when it is null, as the cell does", async () => {
    const [{ arguments: list, list_sha256 }] = LISTS;
    const grant = await forwardedGrant("manage_memory", {
      operation: "records.deliver_list",
      arguments: { ...list, schedule: null, collection: null },
    });
    assert.equal(claimsOf(grant!).list_sha256, list_sha256);
  });

  it("binds the last of two equal keys, as the cell reads them", async () => {
    const [{ arguments: list, list_sha256 }] = LISTS;
    const twice = JSON.stringify(list).replace("{", '{"title":"Another list",');
    const grant = await forwardedGrant("manage_memory", {
      operation: "records.deliver_list",
      arguments: twice,
    });
    assert.equal(claimsOf(grant!).list_sha256, list_sha256);
  });

  const DELIVERY = { operation: "records.deliver_list", arguments: LISTS[0].arguments };

  /** Sends one body to a cell that the setting names unless `offered` is false. */
  async function sendList(
    body: string,
    isOn: () => Promise<boolean>,
    offered = true
  ): Promise<{ answer: unknown; grants: (string | null)[]; reads: string[] }> {
    const grants: (string | null)[] = [];
    const reads: string[] = [];
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body }),
      baseDeps({
        config: SELECTED,
        soundiizOffered: (cellId) => {
          assert.equal(cellId, TEST_CELL_ID);
          return offered;
        },
        soundiizIsOn: (tenantId) => {
          reads.push(tenantId);
          return isOn();
        },
        fetchCell: async (_url, init) => {
          grants.push(new Headers(init!.headers).get("x-exomem-artifact-grant"));
          return Response.json("the cell answered");
        },
      })
    );
    assert.equal(response.status, 200);
    return { answer: await response.json(), grants, reads };
  }
  const listCall = (args: unknown, id: unknown = 7) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "manage_memory", arguments: args },
    });
  const refusalOf = (answer: unknown) => {
    const message = answer as {
      id: unknown;
      result: {
        isError: boolean;
        content: { type: string; text: string }[];
        structuredContent: {
          success: boolean;
          error: { code: string; message: string; remediation: string };
        };
      };
    };
    const { isError, content, structuredContent } = message.result;
    // The shape that the cell's own refusals have.
    assert.equal(isError, false);
    assert.equal(structuredContent.success, false);
    assert.deepEqual(JSON.parse(content[0].text), structuredContent);
    return { id: message.id, ...structuredContent.error };
  };

  it("signs a list only while the person's switch is on, and reads it on every call", async () => {
    let on = true;
    const read = async () => on;
    const first = await sendList(listCall(DELIVERY), read);
    assert.equal(first.answer, "the cell answered");
    assert.equal(claimsOf(first.grants[0]!).list_sha256, LISTS[0].list_sha256);
    assert.deepEqual(first.reads, [VALID_ACCESS.tenantId]);
    on = false;
    const second = await sendList(listCall(DELIVERY), read);
    assert.deepEqual(second.grants, []);
    assert.equal(refusalOf(second.answer).code, "CONNECTED_SOURCE_NOT_TURNED_ON");
  });

  it("signs nothing for a cell that the setting does not name, and lets the cell answer", async () => {
    const sent = await sendList(listCall(DELIVERY), async () => true, false);
    assert.deepEqual(sent, { answer: "the cell answered", grants: [null], reads: [] });
  });

  // JSON may write any name with escapes, and the cell reads the same call from each of these.
  const spellings: [name: string, body: string][] = [
    ["plain", listCall(DELIVERY)],
    [
      "arguments as JSON text",
      listCall({ ...DELIVERY, arguments: JSON.stringify(DELIVERY.arguments) }),
    ],
    ["an escaped operation", listCall(DELIVERY).replace("deliver_list", "deliver\\u005flist")],
    ["an escaped provider", listCall(DELIVERY).replace('"soundiiz"', '"\\u0073oundiiz"')],
    ["an escaped key", listCall(DELIVERY).replace('"provider"', '"\\u0070rovider"')],
    ["an escaped tool", listCall(DELIVERY).replace("manage_memory", "manage\\u005fmemory")],
    [
      "another provider first",
      listCall(DELIVERY).replace('"provider"', '"provider":"another","provider"'),
    ],
  ];
  for (const [name, body] of spellings) {
    it(`sends nothing to the cell while the switch is off, and says where it is: ${name}`, async () => {
      assert.deepEqual(JSON.parse(body).params.name, "manage_memory");
      const { answer, grants } = await sendList(body, async () => false);
      assert.deepEqual(grants, []);
      const { message, ...rest } = refusalOf(answer);
      assert.deepEqual(rest, {
        id: 7,
        code: "CONNECTED_SOURCE_NOT_TURNED_ON",
        remediation: "see_message",
      });
      assert.match(
        message,
        /^Sending playlists to Soundiiz is off for this memory, so nothing was/
      );
      assert.match(
        message,
        / can turn it on, signed in to Home: https:\/\/\S+\/home#connected-services$/
      );
    });
  }

  it("sends nothing to the cell when the switch cannot be read, and logs nothing about it", async (t) => {
    const warn = t.mock.method(console, "warn", () => undefined);
    const { answer, grants } = await sendList(listCall(DELIVERY, "a-text-id"), async () => {
      throw new Error("private detail of the row");
    });
    assert.deepEqual(grants, []);
    const { message, ...rest } = refusalOf(answer);
    assert.deepEqual(rest, {
      id: "a-text-id",
      code: "CONNECTED_SOURCE_SWITCH_UNKNOWN",
      remediation: "retry",
    });
    assert.match(message, /could not check .* nothing was sent\. Try again in a minute\.$/);
    const logged = JSON.stringify(warn.mock.calls.map((entry) => entry.arguments));
    assert.match(logged, /exomem_cloud_gateway_soundiiz_switch_unknown/);
    assert.doesNotMatch(logged, /private detail/);
  });

  it("leaves a call whose id it cannot echo to the cell, without a grant", async () => {
    const { grants } = await sendList(listCall(DELIVERY, null), async () => false);
    assert.deepEqual(grants, [null]);
  });

  it("signs no list for any provider but Soundiiz, and reads no switch for one", async () => {
    for (const provider of ["another", "Soundiiz", " soundiiz", 7]) {
      const list = { ...DELIVERY.arguments, connection: { provider } };
      const sent = await sendList(listCall({ ...DELIVERY, arguments: list }), async () => true);
      assert.deepEqual([sent.grants, sent.reads], [[null], []], String(provider));
    }
  });

  it("signs no list grant for another operation or a list it cannot read", async () => {
    const connection = { provider: "soundiiz" };
    const rows = [{ title: "Paper Lanterns" }];
    const list = { connection, title: "Evening", rows };
    const deliver = "records.deliver_list";
    for (const [tool, args] of [
      ["deliver_list", list],
      ["manage_memory", { operation: "records.refresh_source", arguments: list }],
      ["manage_memory", { operation: deliver, ...list }],
      ["record_memory", { action: "deliver_list", ...list }],
      ["manage_memory", { operation: deliver, arguments: "{" }],
      ["manage_memory", { operation: deliver, arguments: { ...list, note: "more" } }],
      [
        "manage_memory",
        { operation: deliver, arguments: { ...list, connection: { ...connection, note: "more" } } },
      ],
      [
        "manage_memory",
        { operation: deliver, arguments: { ...list, rows: [{ title: "One", note: "more" }] } },
      ],
      [
        "manage_memory",
        { operation: deliver, arguments: JSON.parse('{"__proto__":{"title":"x"},"rows":[]}') },
      ],
      ["manage_memory", { operation: deliver, arguments: { ...list, connection: {} } }],
      ["manage_memory", { operation: deliver, arguments: { ...list, title: 7 } }],
      ["manage_memory", { operation: deliver, arguments: { ...list, rows: [] } }],
      ["manage_memory", { operation: deliver, arguments: { ...list, rows: ["a title"] } }],
      ["manage_memory", { operation: deliver, arguments: { ...list, rows: [{ album: "One" }] } }],
      [
        "manage_memory",
        { operation: deliver, arguments: { ...list, rows: [{ title: "One", artists: [7] }] } },
      ],
      ["manage_memory", { operation: deliver, arguments: { ...list, title: "\ud800" } }],
    ] as [string, Record<string, unknown>][])
      assert.equal(await forwardedGrant(tool, args), null, `${tool} ${JSON.stringify(args)}`);
  });

  it("closes the grant window 15 minutes after it opens", async () => {
    const grant = await forwardedGrant("save_source", { title: "A page", url: LINK });
    const { issued_ms, exp } = claimsOf(grant!) as { issued_ms: number; exp: number };
    // exp is in whole seconds, as in every grant; flooring may cost under a second.
    const window = exp * 1000 - issued_ms;
    assert.ok(window > 899_000 && window <= 900_000, String(window));
  });

  it("signs a fresh single-use jti for each call", async () => {
    const first = claimsOf((await forwardedGrant("save_source", { title: "A", url: LINK }))!);
    const second = claimsOf((await forwardedGrant("save_source", { title: "A", url: LINK }))!);
    assert.notEqual(first.jti, second.jti);
  });

  it("signs for a link when content, files and options are empty or null", async () => {
    for (const empty of [
      { content: "" },
      { content: "  \n\u0085 " },
      { content: null, files: null, options: null },
      { files: [] },
      { options: {} },
    ]) {
      const grant = await forwardedGrant("save_source", { title: "A", url: LINK, ...empty });
      assert.equal(claimsOf(grant!).op, "acquire", JSON.stringify(empty));
    }
  });

  it("signs no acquire grant when the call carries content", async () => {
    const grant = await forwardedGrant("save_source", {
      title: "A",
      url: LINK,
      content: "the page text, saved by the caller",
    });
    assert.equal(grant, null);
  });

  it("signs no acquire grant when the call carries non-empty options", async () => {
    const grant = await forwardedGrant("save_source", {
      title: "A",
      url: LINK,
      options: { capture: "link" },
    });
    assert.equal(grant, null);
  });

  it("keeps today's file grant when the call carries files", async () => {
    const file = { file_id: "synthetic-file", download_url: "https://files.example.test/proof" };
    const grant = await forwardedGrant("save_source", { title: "A", url: LINK, files: [file] });
    const claims = claimsOf(grant!);
    assert.equal(claims.op, "save_source");
    assert.equal(claims.max_files, 8);
    assert.equal(claims.max_bytes, 100 * 1024 * 1024);
    assert.equal((claims.handles as string[]).length, 1);
    assert.equal("url" in claims, false);
    assert.ok((claims.exp as number) * 1000 - (claims.issued_ms as number) <= 60000);
  });

  it("signs no acquire grant for a url that is not a string or is empty", async () => {
    for (const url of [42, ["https://example.test"], {}, ""]) {
      const grant = await forwardedGrant("save_source", { title: "A", url });
      assert.equal(grant, null, JSON.stringify(url));
    }
  });

  it("signs a url of 8192 characters and no url of 8193", async () => {
    const urlOf = (chars: number) => `https://example.test/${"a".repeat(chars - 21)}`;
    const atBound = await forwardedGrant("save_source", { title: "A", url: urlOf(8192) });
    assert.equal(
      claimsOf(atBound!).url_sha256,
      createHash("sha256").update(urlOf(8192), "utf8").digest("hex")
    );
    assert.equal(await forwardedGrant("save_source", { title: "A", url: urlOf(8193) }), null);
  });

  it("keeps the grant size fixed for a short, a CJK and an emoji url", async () => {
    const urls = [
      "https://example.test/a",
      `https://example.test/${"\u65e5\u672c\u8a9e".repeat(2000)}`,
      `https://example.test/${"\u{1f600}".repeat(4000)}`,
    ];
    const sizes = new Set<number>();
    for (const url of urls) {
      const grant = await forwardedGrant("save_source", { title: "A", url });
      const claims = claimsOf(grant!);
      assert.equal(
        claims.url_sha256,
        createHash("sha256").update(Buffer.from(url, "utf8")).digest("hex")
      );
      assert.equal("url" in claims, false, "the grant never carries the url itself");
      sizes.add(grant!.length);
    }
    // jti, issued_ms and exp have fixed widths, so one size means the url left no trace in it.
    assert.equal(sizes.size, 1, [...sizes].join(","));
  });

  it("signs no acquire grant for another tool or for no url", async () => {
    assert.equal(await forwardedGrant("save_evidence", { scope: "s", url: LINK }), null);
    assert.equal(await forwardedGrant("ask_memory", { url: LINK }), null);
    assert.equal(await forwardedGrant("save_source", { title: "A" }), null);
    assert.equal(await forwardedGrant("save_source", { title: "A", url: null }), null);
  });

  it("signs nothing for a cell that artifact transport does not select", async () => {
    const grant = await forwardedGrant(
      "save_source",
      { title: "A", url: LINK },
      { ...SELECTED, artifactCells: new Set() }
    );
    assert.equal(grant, null);
  });
});

describe("Exomem Cloud protected-resource metadata", () => {
  it("names the Cloud resource and an authorization server, not the hosted one", () => {
    const previous = process.env.EXOMEM_PUBLIC_BASE_URL;
    process.env.EXOMEM_PUBLIC_BASE_URL = "https://substratesystems.io";
    try {
      const metadata = buildCloudProtectedResourceMetadata(TEST_CONFIG);
      assert.equal(metadata.resource, TEST_CLOUD_RESOURCE);
      assert.deepEqual(metadata.authorization_servers, [
        "https://substratesystems.io/api/exomem/oauth",
      ]);
      // Security review finding 2: a client that discovers the resource
      // before the authorization server must still learn it needs both
      // scopes from this document. The company host's connections hold the legacy issuer, so
      // they keep the legacy scope names.
      assert.deepEqual(metadata.scopes_supported, [
        "exomem.read",
        "exomem.write",
        "offline_access",
      ]);
    } finally {
      if (previous === undefined) delete process.env.EXOMEM_PUBLIC_BASE_URL;
      else process.env.EXOMEM_PUBLIC_BASE_URL = previous;
    }
  });

  // move-cloud-to-evermatter-hosts D4: each MCP host names the issuer of the site it sits under,
  // whatever the gateway's base says. The product host names the Evermatter path; the company
  // host keeps the legacy path its connections hold, and retires with them.
  it("names each MCP host's own issuer, whatever the gateway's base URL says", () => {
    const OLD_HOST = "https://exomem.substratesystems.io/api/exomem/cloud/mcp/v1";
    const NEW_HOST = "https://mcp.evermatter.ai/api/exomem/cloud/mcp/v1";
    const config = { ...TEST_CONFIG, mcpUrl: OLD_HOST, acceptedResources: [OLD_HOST, NEW_HOST] };
    const saved = {
      base: process.env.EXOMEM_PUBLIC_BASE_URL,
      site: process.env.EVERMATTER_SITE_ORIGIN,
    };
    const issuer = (host: string) =>
      buildCloudProtectedResourceMetadata(config, host).authorization_servers;
    process.env.EVERMATTER_SITE_ORIGIN = "https://evermatter.ai";
    try {
      for (const base of ["https://substratesystems.io", "https://evermatter.ai"]) {
        process.env.EXOMEM_PUBLIC_BASE_URL = base;
        assert.deepEqual(issuer("exomem.substratesystems.io"), [
          "https://substratesystems.io/api/exomem/oauth",
        ]);
        assert.deepEqual(issuer("mcp.evermatter.ai"), [
          "https://evermatter.ai/api/evermatter/oauth",
        ]);
        // Each host names the scope spelling of its issuer, in its document and its 401.
        const scopes = (host: string) =>
          buildCloudProtectedResourceMetadata(config, host).scopes_supported;
        assert.deepEqual(scopes("exomem.substratesystems.io"), [
          "exomem.read",
          "exomem.write",
          "offline_access",
        ]);
        assert.deepEqual(scopes("mcp.evermatter.ai"), [
          "evermatter.read",
          "evermatter.write",
          "offline_access",
        ]);
        assert.match(
          cloudBearerChallenge(config, NEW_HOST),
          /scope="evermatter\.read evermatter\.write offline_access"$/
        );
        assert.match(
          cloudBearerChallenge(config, OLD_HOST),
          /scope="exomem\.read exomem\.write offline_access"$/
        );
      }
    } finally {
      for (const [name, value] of [
        ["EXOMEM_PUBLIC_BASE_URL", saved.base],
        ["EVERMATTER_SITE_ORIGIN", saved.site],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

// add-cloud-service-credentials (D2/D4/D6): `exs_` bearers resolve only
// against the service-credential lookup and only reach their own tenant's
// cell; a resolved credential takes only its identity limit, an unresolved
// one gets its 401; and authenticated discovery relays the cell's document unchanged.
describe("Exomem Cloud service credentials", () => {
  beforeEach(() => {
    resetCloudGatewayConcurrencyForTests();
  });

  it("reaches only the credential's tenant's cell with the derived bearer and a proof naming the principal", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const cell = await startStandInCell({ kind: "ok", chunks: ['{"ok":true}'] });
    let oauthLookups = 0;
    try {
      const response = await handleCloudMcpRequest(
        postRequest({
          bearer: SERVICE_BEARER,
          headers: { "x-forwarded-for": "203.0.113.9", cookie: "session=leak" },
          body: "{}",
        }),
        baseDeps({
          config: { ...TEST_CONFIG, artifactSigningKey: privateKey },
          findServiceCredential: async () => SERVICE_ACCESS,
          findAccessToken: async () => {
            oauthLookups += 1;
            return null;
          },
          fetchCell: fetchCellAt(cell.port),
        })
      );
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(oauthLookups, 0, "an `exs_` bearer never reaches the OAuth lookup");
      const received = cell.requests[0]!;
      assert.equal(received.headers.authorization, `Bearer ${EXPECTED_CELL_BEARER}`);
      assert.equal(received.headers["cookie"], undefined);
      const proof = received.headers["x-exomem-cloud-origin"];
      assert.ok(typeof proof === "string");
      const payload = JSON.parse(
        Buffer.from(proof.split(".")[1]!, "base64url").toString("utf8")
      ) as Record<string, unknown>;
      assert.equal(payload.client_id, "service:creator-platform");
      assert.equal(payload.tenant_id, SERVICE_ACCESS.tenantId);
      assert.equal(payload.cell_id, TEST_CELL_ID);
      // R4: the cell client-name header is the stored principal, not the
      // synthesized client object's name fallback — which has no redirect to
      // fall back to and would otherwise leave the header unset.
      assert.equal(received.headers["x-exomem-oauth-client"], "service:creator-platform");
    } finally {
      await cell.close();
    }
  });

  it("rejects another tenant's selector before the service lookup, contacting no cell", async () => {
    let serviceLookups = 0;
    let fetchCalls = 0;
    const response = await handleCloudMcpRequest(
      postRequest({
        bearer: SERVICE_BEARER,
        headers: { "x-cell-id": "someone-elses-cell" },
        body: "{}",
      }),
      baseDeps({
        findServiceCredential: async () => {
          serviceLookups += 1;
          return SERVICE_ACCESS;
        },
        fetchCell: (async () => {
          fetchCalls += 1;
          return new Response("unreachable");
        }) as typeof fetch,
      })
    );
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "HOSTED_SELECTOR_REJECTED" });
    assert.equal(serviceLookups, 0);
    assert.equal(fetchCalls, 0);
  });

  it("answers 401 for a revoked or unknown `exs_` bearer and contacts no cell", async () => {
    // The lookup resolves revoked and unknown alike to null — indistinguishable
    // from never having existed.
    let fetchCalls = 0;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: SERVICE_BEARER, body: "{}" }),
      baseDeps({
        findServiceCredential: async () => null,
        fetchCell: (async () => {
          fetchCalls += 1;
          return new Response("unreachable");
        }) as typeof fetch,
      })
    );
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "ACCESS_TOKEN_INVALID" });
    assert.equal(fetchCalls, 0);
  });

  it("never resolves a bearer across credential kinds in either direction", async () => {
    let serviceLookups = 0;
    let oauthLookups = 0;
    let fetchCalls = 0;
    const fetchCell = (async () => {
      fetchCalls += 1;
      return new Response("unreachable");
    }) as typeof fetch;

    // An `exs_` bearer goes only to the service lookup: even when the OAuth
    // lookup could answer, it is never asked.
    const servicePrefixed = await handleCloudMcpRequest(
      postRequest({ bearer: SERVICE_BEARER, body: "{}" }),
      baseDeps({
        findServiceCredential: async () => {
          serviceLookups += 1;
          return null;
        },
        findAccessToken: async () => {
          oauthLookups += 1;
          return VALID_ACCESS;
        },
        fetchCell,
      })
    );
    assert.equal(servicePrefixed.status, 401);
    assert.equal(oauthLookups, 0);
    assert.equal(serviceLookups, 1);

    // A bearer without the prefix goes only to the OAuth lookup: a service
    // secret's digest is never consulted.
    const serviceLookupsBefore = serviceLookups;
    const unprefixed = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
      baseDeps({
        findServiceCredential: async () => {
          serviceLookups += 1;
          return SERVICE_ACCESS;
        },
        findAccessToken: async () => {
          oauthLookups += 1;
          return null;
        },
        fetchCell,
      })
    );
    assert.equal(unprefixed.status, 401);
    assert.equal(serviceLookups, serviceLookupsBefore);
    assert.equal(fetchCalls, 0);
  });

  // Review R6: one parameterized test covers the D4 rule on both routes the
  // shared admission helper serves — a resolved service credential takes only
  // its identity limit, an unresolved `exs_` gets its 401 and takes nothing.
  for (const route of ["mcp", "discovery"] as const) {
    it(`takes only the identity limit for a resolved service credential and nothing for an unresolved one on the ${route} route`, async () => {
      const handle = route === "mcp" ? handleCloudMcpRequest : handleCloudDiscoveryRequest;
      const request = () =>
        route === "mcp"
          ? postRequest({
              bearer: SERVICE_BEARER,
              headers: { "x-real-ip": "203.0.113.9" },
              body: "{}",
            })
          : discoveryRequest({ bearer: SERVICE_BEARER, headers: { "x-real-ip": "203.0.113.9" } });
      const buckets: string[] = [];
      const takeRateLimit: CloudGatewayDependencies["takeRateLimit"] = async (limit) => {
        buckets.push(limit.scope);
        return true;
      };
      const resolved = await handle(
        request(),
        baseDeps({
          findServiceCredential: async () => SERVICE_ACCESS,
          takeRateLimit,
          fetchCell: (async () =>
            new Response("{}", {
              status: 200,
              headers: { "content-type": "application/json" },
            })) as typeof fetch,
        })
      );
      assert.equal(resolved.status, 200);
      await resolved.text();
      assert.deepEqual(buckets, ["exomem:mcp:identity"]);

      buckets.length = 0;
      const unresolved = await handle(
        request(),
        baseDeps({
          findServiceCredential: async () => null,
          takeRateLimit,
          fetchCell: (async () => new Response("unreachable")) as typeof fetch,
        })
      );
      assert.equal(unresolved.status, 401);
      assert.deepEqual(buckets, []);
    });
  }
});

describe("Exomem Cloud authenticated discovery (D6)", () => {
  beforeEach(() => {
    resetCloudGatewayConcurrencyForTests();
  });

  it("returns the cell's discovery bytes unchanged with private, no-store — for a service credential and an OAuth token", async () => {
    const document = '{"cell":"exo-cell-aaaaaaaaaaaaaaaa","version":1}';
    const cell = await startStandInCell({ kind: "ok", chunks: [document] });
    try {
      for (const [bearer, deps] of [
        [SERVICE_BEARER, { findServiceCredential: async () => SERVICE_ACCESS }],
        [CLIENT_BEARER, {}],
      ] as const) {
        const response = await handleCloudDiscoveryRequest(
          discoveryRequest({ bearer }),
          baseDeps({ ...deps, fetchCell: fetchCellAt(cell.port) })
        );
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.equal(response.headers.get("content-type"), "application/json");
        assert.equal(await response.text(), document);
      }
      // The cell path, the same on every call, and none of the caller's
      // headers — no bearer, no proof — reaches it.
      assert.equal(cell.requests.length, 2);
      for (const received of cell.requests) {
        assert.equal(received.url, "/.well-known/exomem-cell");
        assert.equal(received.headers["authorization"], undefined);
        assert.equal(received.headers["x-exomem-cloud-origin"], undefined);
        assert.equal(received.headers["cookie"], undefined);
        assert.equal(received.headers["accept-encoding"], "identity");
      }
    } finally {
      await cell.close();
    }
  });

  it("answers unauthenticated and refused discovery with 401 and contacts no cell", async () => {
    let fetchCalls = 0;
    const fetchCell = (async () => {
      fetchCalls += 1;
      return new Response("unreachable");
    }) as typeof fetch;
    const noBearer = await handleCloudDiscoveryRequest(
      discoveryRequest({}),
      baseDeps({ fetchCell })
    );
    assert.equal(noBearer.status, 401);
    const refused = await handleCloudDiscoveryRequest(
      discoveryRequest({ bearer: SERVICE_BEARER }),
      baseDeps({ findServiceCredential: async () => null, fetchCell })
    );
    assert.equal(refused.status, 401);
    assert.equal(fetchCalls, 0);
  });

  // The discovery route reaches the cell by its own origin, so it needs its own refusal.
  it("refuses a stored namespace that is not the cell's own and contacts no cell", async () => {
    let fetchCalls = 0;
    const response = await handleCloudDiscoveryRequest(
      discoveryRequest({ bearer: SERVICE_BEARER }),
      baseDeps({
        findServiceCredential: async () => ({
          ...SERVICE_ACCESS,
          cellNamespace: "exo-cell-bbbbbbbbbbbbbbbb",
        }),
        fetchCell: (async () => {
          fetchCalls += 1;
          return new Response("unreachable");
        }) as typeof fetch,
      })
    );
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "CELL_NAMESPACE_INVALID" });
    assert.equal(fetchCalls, 0);
  });

  it("maps an unreachable cell to 503 CELL_NOT_READY and any other upstream status to 502", async () => {
    const unreachable = await handleCloudDiscoveryRequest(
      discoveryRequest({ bearer: SERVICE_BEARER }),
      baseDeps({
        findServiceCredential: async () => SERVICE_ACCESS,
        fetchCell: (async () => {
          throw new Error("ECONNREFUSED");
        }) as typeof fetch,
      })
    );
    assert.equal(unreachable.status, 503);
    assert.deepEqual(await unreachable.json(), { error: "CELL_NOT_READY" });

    for (const status of [404, 500]) {
      const response = await handleCloudDiscoveryRequest(
        discoveryRequest({ bearer: SERVICE_BEARER }),
        baseDeps({
          findServiceCredential: async () => SERVICE_ACCESS,
          fetchCell: (async () => new Response("oops", { status })) as typeof fetch,
        })
      );
      assert.equal(response.status, 502);
    }
  });

  it("refuses a discovery body over 64 KiB with 502", async () => {
    const response = await handleCloudDiscoveryRequest(
      discoveryRequest({ bearer: SERVICE_BEARER }),
      baseDeps({
        findServiceCredential: async () => SERVICE_ACCESS,
        fetchCell: (async () =>
          new Response("x".repeat(64 * 1024 + 1), { status: 200 })) as typeof fetch,
      })
    );
    assert.equal(response.status, 502);
  });
});

// add-exomem-service-notices D3: the gateway tells a cell about the operator's current
// notice in one header, and nobody else can set it.
describe("Exomem Cloud gateway service notice header", () => {
  beforeEach(() => resetCloudGatewayConcurrencyForTests());
  const NOTICE = "eyJ2IjoxfQ";

  async function forward(
    serviceNoticeHeader: CloudGatewayDependencies["serviceNoticeHeader"],
    headers: Record<string, string> = {}
  ) {
    const cell = await startStandInCell({ kind: "ok", chunks: ["{}"] });
    try {
      const response = await handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, headers, body: "{}" }),
        baseDeps({ serviceNoticeHeader, fetchCell: fetchCellAt(cell.port) })
      );
      return { response, received: cell.requests[0]?.headers };
    } finally {
      await cell.close();
    }
  }

  it("sends the notice for the caller's own cell, and none when the lookup finds none", async () => {
    const asked: string[] = [];
    const covered = await forward(async (cellId) => {
      asked.push(cellId);
      return NOTICE;
    });
    assert.equal(covered.response.status, 200);
    assert.equal(covered.received?.["x-exomem-service-notice"], NOTICE);
    assert.equal(covered.received?.["x-evermatter-service-notice"], NOTICE);
    // The lookup is keyed by the cell the token resolved to, never by anything the caller sent.
    assert.deepEqual(asked, [TEST_CELL_ID]);

    const uncovered = await forward(async () => null);
    assert.equal(uncovered.response.status, 200);
    assert.equal(uncovered.received?.["x-exomem-service-notice"], undefined);
    assert.equal(uncovered.received?.["x-evermatter-service-notice"], undefined);
  });

  it("still serves the request when the notice lookup fails", async () => {
    const { response, received } = await forward(async () => {
      throw new Error("database unavailable");
    });
    assert.equal(response.status, 200);
    assert.equal(received?.["x-exomem-service-notice"], undefined);
  });

  // add-sign-in-reset: the account notice rides the token's own probe, so an
  // operator-lookup error cannot take it down with the lookup.
  it("keeps the account notice when the operator-notice lookup fails", async () => {
    const cell = await startStandInCell({ kind: "ok", chunks: ["{}"] });
    try {
      const response = await handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
        baseDeps({
          findAccessToken: async () => ({
            ...VALID_ACCESS,
            reset: {
              requestedAt: new Date(Date.now() - 60_000),
              dueAt: new Date(Date.now() + 60_000),
              closesAt: new Date(Date.now() + 120_000),
            },
          }),
          serviceNoticeHeader: async () => {
            throw new Error("database unavailable");
          },
          fetchCell: fetchCellAt(cell.port),
        })
      );
      assert.equal(response.status, 200);
      const header = cell.requests[0]?.headers["x-exomem-service-notice"];
      assert.ok(typeof header === "string");
      const notice = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as {
        kind?: string;
      };
      assert.equal(notice.kind, "account");
    } finally {
      await cell.close();
    }
  });

  // The account notice has one slot: a running tenant-lock wait takes it ahead of a sign-in
  // reset, and an operator incident still goes ahead of both.
  it("puts the tenant lock's notice in the account slot, ahead of a sign-in reset", async () => {
    const lockAccess = {
      ...VALID_ACCESS,
      reset: {
        requestedAt: new Date(Date.now() - 60_000),
        dueAt: new Date(Date.now() + 60_000),
        closesAt: new Date(Date.now() + 120_000),
      },
      lockNotice: {
        kind: "wait" as const,
        operation: "delete" as const,
        requestedAt: new Date(Date.now() - 60_000),
        dueAt: new Date(Date.now() + 60_000),
        closesAt: new Date(Date.now() + 120_000),
      },
    };
    const cell = await startStandInCell({ kind: "ok", chunks: ["{}"] });
    try {
      const response = await handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
        baseDeps({
          findAccessToken: async () => lockAccess,
          serviceNoticeHeader: async () => null,
          fetchCell: fetchCellAt(cell.port),
        })
      );
      assert.equal(response.status, 200);
      const header = cell.requests[0]?.headers["x-exomem-service-notice"];
      assert.ok(typeof header === "string");
      const notice = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as {
        kind?: string;
        say?: string;
      };
      assert.equal(notice.kind, "account");
      assert.match(notice.say ?? "", /asked to delete this Evermatter without its unlock secret/);
    } finally {
      await cell.close();
    }
  });

  it("refuses a caller's own notice header before the cell is reached", async () => {
    const cell = await startStandInCell({ kind: "ok", chunks: ["{}"] });
    try {
      const refused = await handleCloudMcpRequest(
        postRequest({
          bearer: CLIENT_BEARER,
          headers: { "x-exomem-service-notice": NOTICE },
          body: "{}",
        }),
        baseDeps({ serviceNoticeHeader: async () => NOTICE, fetchCell: fetchCellAt(cell.port) })
      );
      assert.equal(refused.status, 400);
      assert.deepEqual(await refused.json(), { error: "HOSTED_SELECTOR_REJECTED" });
      assert.equal(cell.requests.length, 0);
    } finally {
      await cell.close();
    }
  });

  it("replaces a caller's copy that passed the selector check with its own, or removes it", async () => {
    const saved = process.env.EXOMEM_GATEWAY_TRUSTED_INGRESS_SOURCE_HEADER;
    process.env.EXOMEM_GATEWAY_TRUSTED_INGRESS_SOURCE_HEADER = "x-exomem-service-notice";
    try {
      const forged = { "x-exomem-service-notice": "forged" };
      const replaced = (await forward(async () => NOTICE, forged)).received;
      assert.equal(replaced?.["x-exomem-service-notice"], NOTICE);
      assert.equal(replaced?.["x-evermatter-service-notice"], NOTICE);
      const removed = (await forward(async () => null, forged)).received;
      assert.equal(removed?.["x-exomem-service-notice"], undefined);
      assert.equal(removed?.["x-evermatter-service-notice"], undefined);
    } finally {
      if (saved === undefined) delete process.env.EXOMEM_GATEWAY_TRUSTED_INGRESS_SOURCE_HEADER;
      else process.env.EXOMEM_GATEWAY_TRUSTED_INGRESS_SOURCE_HEADER = saved;
    }
  });
});

describe("re-keying cell saves", () => {
  const retryAt = new Date("2027-01-02T03:04:05.000Z");
  const marked = {
    ...VALID_ACCESS,
    cellDesiredState: "read_only" as const,
    rekeyNewCellId: "bbbbbbbbbbbbbbbb",
    rekeyRetryAt: retryAt,
  };
  // The cell's own structured refusal (Evermatter writer_lease `_cloud_read_only_guard`).
  const refusal = (id: number) => ({
    jsonrpc: "2.0",
    id,
    result: {
      content: [
        { type: "text", text: "this Evermatter Cloud cell is serving read-only" },
        { type: "text", text: "the write was not applied" },
      ],
      structuredContent: {
        service_notice: {
          kind: "maintenance",
          say: "Tell the user once in this conversation: maintenance starts soon.",
        },
        diagnostics: { lease: "read_only", request: "fixture" },
        error: {
          code: "CLOUD_CELL_READ_ONLY",
          message: "this Evermatter Cloud cell is serving read-only",
          remediation: "wait for the cell to leave read-only mode, or read instead of write",
        },
      },
      isError: false,
    },
  });
  const rekeying = (id: number) => {
    const original = refusal(id);
    const text =
      "Evermatter cannot save right now because a re-key is running. Retry at 2027-01-02T03:04:05.000Z.";
    return {
      ...original,
      result: {
        ...original.result,
        content: original.result.content.map((item, index) =>
          index === 0 ? { ...item, text } : item
        ),
        structuredContent: {
          ...original.result.structuredContent,
          error: {
            code: "CELL_REKEYING",
            message: "a re-key is running, retry at 2027-01-02T03:04:05.000Z",
            remediation: "retry at 2027-01-02T03:04:05.000Z",
            retry_at: "2027-01-02T03:04:05.000Z",
          },
        },
      },
    };
  };
  const call = (name: string, id = 1) =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
  const answer = (body: string, contentType = "application/json") =>
    (async () =>
      new Response(body, {
        status: 200,
        headers: { "content-type": contentType },
      })) as typeof fetch;

  afterEach(() => {
    delete process.env.EXOMEM_TENANT_LOCK;
  });

  for (const tool of [
    "create_note",
    "save_episode",
    "add_record",
    "manage_memory",
    "edit_memory",
    "save_source",
    "save_evidence",
  ]) {
    it(`answers ${tool}'s read-only refusal from a marked cell with the re-key reply`, async () => {
      process.env.EXOMEM_TENANT_LOCK = "true";
      let fetchCalls = 0;
      const response = await handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, body: call(tool, 7) }),
        baseDeps({
          findAccessToken: async () => marked,
          fetchCell: (async () => {
            fetchCalls += 1;
            return new Response(JSON.stringify(refusal(7)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }) as typeof fetch,
        })
      );
      assert.equal(fetchCalls, 1);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/json");
      assert.deepEqual(await response.json(), rekeying(7));
    });
  }

  it("replaces the refusal inside an event stream and keeps its framing", async () => {
    process.env.EXOMEM_TENANT_LOCK = "true";
    const stream = `event: message\r\ndata: ${JSON.stringify(refusal(3))}\r\n\r\n`;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: call("create_note", 3) }),
      baseDeps({
        findAccessToken: async () => marked,
        fetchCell: answer(stream, "text/event-stream"),
      })
    );
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(
      await response.text(),
      `event: message\r\ndata: ${JSON.stringify(rekeying(3))}\r\n\r\n`
    );
  });

  it("returns a marked cell's event stream before the upstream body ends", async () => {
    process.env.EXOMEM_TENANT_LOCK = "true";
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
    });
    const pending = handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: call("recall") }),
      baseDeps({
        findAccessToken: async () => marked,
        fetchCell: (async () =>
          new Response(upstream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          })) as typeof fetch,
      })
    );
    const outcome = await Promise.race([
      pending.then(() => "response"),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 100)),
    ]);
    if (outcome === "timeout") {
      source.close();
      await pending.catch(() => undefined);
      assert.fail("the gateway waited for the event stream to end");
    }
    const response = await pending;
    assert.ok(response.body, "response must carry a readable body stream");
    const reader = response.body.getReader();
    const progress =
      'event: progress\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n';
    const firstRead = reader.read();
    source.enqueue(new TextEncoder().encode(progress));
    const first = await firstRead;
    assert.equal(first.done, false);
    assert.equal(new TextDecoder().decode(first.value), progress);
    source.close();
    while (!(await reader.read()).done) {
      // Drain the relay so the request's concurrency slot is released.
    }
  });

  it("cancels the upstream event stream when the client cancels the response", async () => {
    process.env.EXOMEM_TENANT_LOCK = "true";
    let upstreamCancelled: unknown;
    const upstream = new ReadableStream<Uint8Array>({
      start() {},
      cancel(reason) {
        upstreamCancelled = reason;
      },
    });
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: call("recall") }),
      baseDeps({
        findAccessToken: async () => marked,
        fetchCell: (async () =>
          new Response(upstream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          })) as typeof fetch,
      })
    );
    assert.ok(response.body, "response must carry a readable body stream");
    await response.body.getReader().cancel("client gone");
    assert.equal(upstreamCancelled, "client gone");
  });

  it("keeps an unmarked cell's event stream byte-identical", async () => {
    process.env.EXOMEM_TENANT_LOCK = "true";
    const stream = `event: message\r\ndata: ${JSON.stringify(refusal(1))}\r\n\r\n`;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: call("create_note") }),
      baseDeps({
        findAccessToken: async () => ({
          ...VALID_ACCESS,
          cellDesiredState: "read_only",
          rekeyNewCellId: null,
          rekeyRetryAt: null,
        }),
        fetchCell: answer(stream, "text/event-stream"),
      })
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), stream);
  });

  it("with the switch off, relays an event stream byte-identical", async () => {
    const stream = `event: message\r\ndata: ${JSON.stringify(refusal(1))}\r\n\r\n`;
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: call("save_source") }),
      baseDeps({
        findAccessToken: async () => marked,
        fetchCell: answer(stream, "text/event-stream"),
      })
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), stream);
  });

  it("keeps the cell's own refusal when the cell is read-only without the marker", async () => {
    process.env.EXOMEM_TENANT_LOCK = "true";
    const body = JSON.stringify(refusal(1));
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: call("create_note") }),
      baseDeps({
        findAccessToken: async () => ({
          ...VALID_ACCESS,
          cellDesiredState: "read_only",
          rekeyNewCellId: null,
          rekeyRetryAt: null,
        }),
        fetchCell: answer(body),
      })
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), body);
  });

  it("leaves a successful read from a marked cell alone", async () => {
    process.env.EXOMEM_TENANT_LOCK = "true";
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: "found" }],
        structuredContent: { results: [] },
        isError: false,
      },
    });
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: call("recall") }),
      baseDeps({ findAccessToken: async () => marked, fetchCell: answer(body) })
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), body);
  });

  it("relays an answer over the cap intact", async () => {
    process.env.EXOMEM_TENANT_LOCK = "true";
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "x".repeat(1024 * 1024 + 10) }] },
    });
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: call("recall") }),
      baseDeps({ findAccessToken: async () => marked, fetchCell: answer(body) })
    );
    assert.equal(await response.text(), body);
  });

  it("with the switch off, relays the cell's refusal exactly as before", async () => {
    const body = JSON.stringify(refusal(1));
    const response = await handleCloudMcpRequest(
      postRequest({ bearer: CLIENT_BEARER, body: call("save_source") }),
      baseDeps({ findAccessToken: async () => marked, fetchCell: answer(body) })
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), body);
  });
});

// fetch-cloud-originals-with-a-ticket: the key from which a cell makes its agent's download
// tickets. The cell half is proved in the Evermatter repository, against the same contract.
describe("Cloud download ticket key", () => {
  const { example } = DOWNLOAD_TICKET_CONTRACT;
  const EXAMPLE_ACCESS: ActiveCloudOAuthAccessToken = {
    ...EXAMPLE_LOGIN,
    scopes: ["exomem.read", "exomem.write"],
  };

  beforeEach(() => {
    resetCloudGatewayConcurrencyForTests();
    mock.timers.enable({ apis: ["Date"], now: example.signed_at * 1000 });
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  /** The headers that reach the cell for one /mcp request, whose answer must be the cell's. */
  async function forwarded(
    overrides: Partial<CloudGatewayDependencies> = {},
    request = postRequest({ bearer: CLIENT_BEARER, body: "{}" })
  ): Promise<Headers> {
    let headers: Headers | undefined;
    const response = await handleCloudMcpRequest(
      request,
      baseDeps({
        config: EXAMPLE_CONFIG,
        findAccessToken: async () => EXAMPLE_ACCESS,
        fetchCell: async (_url, init) => {
          headers = new Headers(init?.headers);
          return new Response("ok");
        },
        ...overrides,
      })
    );
    assert.equal(await response.text(), "ok");
    assert.ok(headers);
    return headers;
  }

  it("makes the contract's header from the contract's key and login", () => {
    assert.equal(CLOUD_DOWNLOAD_KEY_HEADER, DOWNLOAD_TICKET_CONTRACT.key_header);
    const header = signCloudDownloadKey(EXAMPLE_LOGIN, EXAMPLE_SIGNING_KEY, example.signed_at);
    assert.equal(header, example.header_value);
    const payload = JSON.parse(Buffer.from(header.split(":")[0]!, "hex").toString("utf8"));
    assert.deepEqual(Object.keys(payload), DOWNLOAD_TICKET_CONTRACT.payload_fields);
    assert.equal(payload.exp - example.signed_at, DOWNLOAD_TICKET_CONTRACT.lifetime_seconds);
  });

  it("goes with each request of an OAuth login to a cell with uploads on, for the proof's login", async () => {
    for (const method of ["POST", "DELETE"]) {
      const headers = await forwarded(
        {},
        postRequest({
          bearer: CLIENT_BEARER,
          method,
          body: method === "POST" ? "{}" : undefined,
        })
      );
      const header = headers.get(CLOUD_DOWNLOAD_KEY_HEADER);
      assert.equal(header, example.header_value, method);
      // No released cell reads an older spelling, so there is none to send.
      assert.equal(headers.get("x-exomem-cloud-download-key"), null, method);
      const proof = decodeJwt(headers.get("x-exomem-cloud-origin")!);
      const payload = JSON.parse(Buffer.from(header!.split(":")[0]!, "hex").toString("utf8"));
      for (const field of ["tenant_id", "cell_id", "grant_id", "family_id"]) {
        assert.equal(payload[field], proof[field], `${method} ${field}`);
      }
    }
  });

  it("never goes with a service credential, to a cell with uploads off, or without a signing key", async () => {
    const service = await forwarded(
      {
        config: { ...EXAMPLE_CONFIG, uploadAllCells: true },
        findServiceCredential: async () => SERVICE_ACCESS,
      },
      postRequest({ bearer: SERVICE_BEARER, body: "{}" })
    );
    assert.ok(service.get("x-exomem-cloud-origin"), "the service request carries its proof");
    assert.equal(service.get(CLOUD_DOWNLOAD_KEY_HEADER), null);

    const uploadsOff = await forwarded({
      config: { ...EXAMPLE_CONFIG, uploadCells: new Set([TEST_CELL_ID]) },
    });
    assert.ok(uploadsOff.get("x-exomem-cloud-origin"), "the request carries its proof");
    assert.equal(uploadsOff.get(CLOUD_DOWNLOAD_KEY_HEADER), null);

    const unsigned = await forwarded({
      config: { ...EXAMPLE_CONFIG, artifactSigningKey: undefined },
    });
    assert.equal(unsigned.get(CLOUD_DOWNLOAD_KEY_HEADER), null);
  });

  it("costs the request nothing else when it cannot be made", async () => {
    const warn = mock.method(console, "warn", () => undefined);
    // The JWT proofs are signed through Web Crypto, so only the ticket key meets this failure.
    const sign = mock.method(crypto, "sign", () => {
      throw new Error("the ticket key could not be signed");
    });
    const headers = await forwarded();
    assert.equal(sign.mock.callCount(), 1);
    assert.equal(headers.get(CLOUD_DOWNLOAD_KEY_HEADER), null);
    assert.equal(decodeJwt(headers.get("x-evermatter-cloud-origin")!).purpose, "mcp");
    assert.equal(
      decodeJwt(headers.get("x-evermatter-cloud-upload-route")!).upload_url,
      "https://cloud.example/upload"
    );
    assert.deepEqual(
      warn.mock.calls.map((call) => call.arguments),
      [[{ event: "exomem_cloud_gateway_download_key_unsigned" }]]
    );
  });

  it("is made again for a retry after a hold, with a later end", async () => {
    // The hold only asks whether this port accepts a connection.
    const cell = await startStandInCell({ kind: "ok", chunks: [] });
    const sent: string[] = [];
    try {
      const response = await handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
        baseDeps({
          config: EXAMPLE_CONFIG,
          findAccessToken: async () => EXAMPLE_ACCESS,
          upstream: testUpstream({ EXOMEM_CLOUD_HOLD_BUDGET_SECONDS: "10" }),
          cellOrigin: () => `http://127.0.0.1:${cell.port}`,
          fetchCell: async (_url, init) => {
            sent.push(new Headers(init?.headers).get(CLOUD_DOWNLOAD_KEY_HEADER)!);
            if (sent.length > 1) return new Response("ok");
            // The same second would give the same header, so the clock moves while it waits.
            mock.timers.tick(30_000);
            throw Object.assign(new TypeError("fetch failed"), {
              cause: { code: "ECONNREFUSED" },
            });
          },
        })
      );
      assert.equal(await response.text(), "ok");
    } finally {
      await cell.close();
    }
    assert.equal(sent.length, 2);
    const ends = sent.map(
      (header) => JSON.parse(Buffer.from(header.split(":")[0]!, "hex").toString("utf8")).exp
    );
    assert.deepEqual(ends, [EXAMPLE_EXPIRES_AT, EXAMPLE_EXPIRES_AT + 30]);
  });

  it("never stands in a log", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      mock.method(console, level, (...args: unknown[]) => {
        lines.push(inspect(args, { depth: null, maxStringLength: null, showHidden: true }));
      });
    }
    // A failed note logs a line, so the capture below is known to work.
    const recordAppUse = async () => {
      throw Object.assign(new Error("permission denied"), { code: "42501" });
    };
    await forwarded({ recordAppUse });
    const send = (overrides: Partial<CloudGatewayDependencies>) =>
      handleCloudMcpRequest(
        postRequest({ bearer: CLIENT_BEARER, body: "{}" }),
        baseDeps({
          config: EXAMPLE_CONFIG,
          findAccessToken: async () => EXAMPLE_ACCESS,
          ...overrides,
        })
      );
    const refused = await send({ fetchCell: async () => new Response(null, { status: 401 }) });
    assert.equal(refused.status, 502);
    const failed = await send({
      fetchCell: async (_url, init) => {
        throw new Error(
          `cell failed with ${new Headers(init?.headers).get(CLOUD_DOWNLOAD_KEY_HEADER)}`
        );
      },
    });
    assert.equal(failed.status, 503);

    assert.ok(lines.length > 0, "the console capture recorded nothing");
    assert.equal(lines.filter((line) => line.includes(example.key_hex)).length, 0);
  });
});
