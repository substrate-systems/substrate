import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { jwtVerify } from "jose";
import { deriveCloudCellBearer } from "../../lib/exomem-hosted/cloud-cell-bearer";
import {
  loadExomemCloudConfig,
  type ExomemCloudConfig,
} from "../../lib/exomem-hosted/cloud-config";
import type { ActiveCloudOAuthLogin } from "../../lib/exomem-hosted/cloud-oauth";
import {
  handleCloudMcpRequest,
  handleCloudUploadRequest,
  resetCloudGatewayConcurrencyForTests,
  type CloudGatewayDependencies,
} from "../cloud-handler";
import { cloudArtifactTransportEnabled } from "../cloud-artifacts";
import {
  CLOUD_UPLOAD_ENVELOPES,
  cloudUploadEnabled,
  cloudUploadsConfigured,
  signCloudUploadRoute,
} from "../cloud-origin";
import { testUpstream } from "./upstream-fixture";

// bridge-cloud-agent-uploads: the gateway half of the Cloud upload handoff.
// The cell half, and the two together, are proved in the Exomem repository
// and in the sandbox workflow.

const CELL = "aaaaaaaaaaaaaaaa";
const RESOURCE = "https://cloud.example.test/mcp/v1";
const CELL_TOKEN_KEY = Buffer.alloc(32, 7);
const NONCE = "ab".repeat(32);
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const CONFIG: ExomemCloudConfig = {
  mcpUrl: RESOURCE,
  acceptedResources: [RESOURCE],
  mcpPath: "/api/exomem/cloud/mcp/v1",
  cellTokenKey: CELL_TOKEN_KEY,
  artifactSigningKey: privateKey,
  uploadCells: new Set([CELL]),
};
const LOGIN: ActiveCloudOAuthLogin = {
  familyId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  grantId: "1d4f6a2e-5b3c-4e7d-8f9a-0b1c2d3e4f5a",
  userId: "3c2b1a09-8f7e-4d6c-9b5a-4f3e2d1c0b9a",
  tenantId: "6f1c1b7e-2a4b-4c55-9d8e-0a1b2c3d4e5f",
  clientId: "https://client.example.test/oauth/metadata.json",
  resource: RESOURCE,
  cellId: CELL,
  cellNamespace: null,
  cellDesiredState: "running",
  client: {
    clientName: null,
    admissionMode: "cimd",
    platform: "claude",
    cimdHost: "claude.ai",
    clientContext: "conversation",
    redirectUris: ["https://client.example.test/callback"],
  },
  firstParty: false,
  reset: null,
};

async function handoffToken(login = LOGIN, key = privateKey): Promise<string> {
  const capsule = await signCloudUploadRoute(login, key);
  return `exomem-cloud-upload:v1:${Buffer.from(capsule, "ascii").toString("hex")}:${NONCE}`;
}

/** An upload whose body records whether anything pulled it. */
function uploadRequest(token: string): { request: Request; bodyRead: () => boolean } {
  let pulled = false;
  // No queue to fill, so only a reader triggers pull.
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulled = true;
        controller.enqueue(new TextEncoder().encode("--x\r\n...original bytes...\r\n--x--\r\n"));
        controller.close();
      },
    },
    { highWaterMark: 0 }
  );
  const request = new Request("http://gateway.invalid/upload", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "multipart/form-data; boundary=x",
    },
    body,
    duplex: "half",
  } as RequestInit);
  return { request, bodyRead: () => pulled };
}

function deps(overrides: Partial<CloudGatewayDependencies> = {}): CloudGatewayDependencies {
  return {
    upstream: testUpstream(),
    config: CONFIG,
    findLogin: async () => LOGIN,
    takeRateLimit: async () => true,
    fetchCell: async () => assert.fail("the cell was contacted"),
    // These tests are not about service notices; the real lookup would reach for a database.
    serviceNoticeHeader: async () => null,
    ...overrides,
  };
}

/** The headers that the gateway forwards to the cell for one signed-in /mcp request. */
async function forwardMcp(config: ExomemCloudConfig, login = LOGIN): Promise<Headers> {
  let forwarded: Headers | undefined;
  await handleCloudMcpRequest(
    new Request("http://gateway.invalid/api/exomem/cloud/mcp/v1", {
      method: "POST",
      headers: { authorization: `Bearer ${"a".repeat(43)}` },
      body: "{}",
    }),
    {
      config,
      upstream: testUpstream(),
      findAccessToken: async () => ({ ...login, scopes: ["exomem.read", "exomem.write"] }),
      recordAppUse: async () => undefined,
      takeRateLimit: async () => true,
      serviceNoticeHeader: async () => null,
      fetchCell: async (_url, init) => {
        forwarded = new Headers(init?.headers);
        return new Response("ok");
      },
    }
  );
  return forwarded!;
}

describe("Cloud upload handoff at the gateway", () => {
  beforeEach(() => resetCloudGatewayConcurrencyForTests());
  afterEach(() => {
    delete process.env.EXOMEM_TENANT_LOCK;
  });

  it("gives an upload cell this login's origin proof and the route capsule", async () => {
    const headers = await forwardMcp(CONFIG);

    const origin = await jwtVerify(headers.get("x-exomem-cloud-origin")!, publicKey, {
      issuer: RESOURCE,
      audience: "exomem-cloud-origin",
    });
    assert.deepEqual(
      [origin.payload.tenant_id, origin.payload.cell_id, origin.payload.client_id],
      [LOGIN.tenantId, CELL, LOGIN.clientId]
    );
    assert.deepEqual(
      [origin.payload.grant_id, origin.payload.family_id, origin.payload.purpose],
      [LOGIN.grantId, LOGIN.familyId, "mcp"]
    );
    const route = await jwtVerify(headers.get("x-exomem-cloud-upload-route")!, publicKey, {
      issuer: RESOURCE,
      audience: "exomem-cloud-upload-route",
    });
    assert.equal(route.payload.upload_url, "https://cloud.example.test/upload");
    assert.equal(route.payload.family_id, LOGIN.familyId);
    assert.ok(route.payload.exp! - route.payload.iat! <= 900);
    // A route capsule never verifies as origin, so a leaked handoff cannot impersonate a request.
    await assert.rejects(
      jwtVerify(headers.get("x-exomem-cloud-upload-route")!, publicKey, {
        audience: "exomem-cloud-origin",
      })
    );
  });

  it("gives a cell that no upload selects the origin proof and no route capsule", async () => {
    const headers = await forwardMcp({ ...CONFIG, uploadCells: new Set(["bbbbbbbbbbbbbbbb"]) });

    assert.ok(headers.get("x-exomem-cloud-origin"), "the origin proof is missing");
    const origin = await jwtVerify(headers.get("x-exomem-cloud-origin")!, publicKey, {
      issuer: RESOURCE,
      audience: "exomem-cloud-origin",
    });
    assert.deepEqual(
      [origin.payload.tenant_id, origin.payload.cell_id, origin.payload.purpose],
      [LOGIN.tenantId, CELL, "mcp"]
    );
    assert.equal(headers.get("x-exomem-cloud-upload-route"), null);
  });

  it("forwards the request without either header when the proof cannot be signed", async (context) => {
    const warn = context.mock.method(console, "warn", () => undefined);
    // An empty client_id fails the origin schema, so signing throws.
    const headers = await forwardMcp(CONFIG, { ...LOGIN, clientId: "" });

    assert.equal(headers.get("x-exomem-cloud-origin"), null);
    assert.equal(headers.get("x-exomem-cloud-upload-route"), null);
    assert.ok(
      warn.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          { event: "exomem_cloud_gateway_upload_origin_unsigned" },
        ])
      )
    );
  });

  it("sends neither header while no signing key is configured", async () => {
    const headers = await forwardMcp({ ...CONFIG, artifactSigningKey: undefined });

    assert.equal(headers.get("x-exomem-cloud-origin"), null);
    assert.equal(headers.get("x-exomem-cloud-upload-route"), null);
  });

  it("refuses an identity too long for the agent's handoff instead of truncating it", async () => {
    await assert.rejects(
      signCloudUploadRoute({ ...LOGIN, clientId: "x".repeat(4096) }, privateKey)
    );
  });

  it("refuses a resumable envelope on the one-request upload route before reading the body", async () => {
    const token = (await handoffToken()).replace(
      CLOUD_UPLOAD_ENVELOPES.upload.envelope,
      CLOUD_UPLOAD_ENVELOPES.resumable.envelope
    );
    const { request, bodyRead } = uploadRequest(token);
    const response = await handleCloudUploadRequest(request, deps());
    assert.equal(response.status, 401);
    assert.equal(bodyRead(), false);
  });

  it("refuses before reading the body or contacting a cell when the handoff's login is not current", async () => {
    const { privateKey: otherKey } = generateKeyPairSync("ed25519");
    const cases: Array<[string, () => Promise<string>, Partial<CloudGatewayDependencies>, number]> =
      [
        ["revoked or blocked login", () => handoffToken(), { findLogin: async () => null }, 401],
        [
          "another tenant's login",
          () => handoffToken(),
          {
            findLogin: async () => ({ ...LOGIN, tenantId: "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d" }),
          },
          401,
        ],
        [
          "a moved cell",
          () => handoffToken(),
          { findLogin: async () => ({ ...LOGIN, cellId: "bbbbbbbbbbbbbbbb" }) },
          401,
        ],
        [
          "a deselected cell",
          () => handoffToken(),
          { config: { ...CONFIG, uploadCells: new Set(["bbbbbbbbbbbbbbbb"]) } },
          401,
        ],
        ["a capsule from another signer", () => handoffToken(LOGIN, otherKey), {}, 401],
        [
          "an altered capsule encoding",
          async () =>
            (await handoffToken()).replace(
              /:([0-9a-f]+):/,
              (_m, hex: string) => `:${hex.toUpperCase()}:`
            ),
          {},
          401,
        ],
        [
          "a stopped cell",
          () => handoffToken(),
          { findLogin: async () => ({ ...LOGIN, cellDesiredState: "stopped" }) },
          503,
        ],
        [
          "a read-only cell",
          () => handoffToken(),
          { findLogin: async () => ({ ...LOGIN, cellDesiredState: "read_only" }) },
          503,
        ],
      ];
    for (const [name, token, overrides, status] of cases) {
      const { request, bodyRead } = uploadRequest(await token());
      const response = await handleCloudUploadRequest(request, deps(overrides));
      assert.equal(response.status, status, name);
      assert.equal(bodyRead(), false, name);
    }
  });

  // A cell that cellctl placed under the new name must be reached there: the original name would
  // be a different namespace, so the upload would fail for every such cell.
  it("streams to the namespace cellctl stored for the cell", async () => {
    let url = "";
    const { request } = uploadRequest(await handoffToken());
    const response = await handleCloudUploadRequest(
      request,
      deps({
        findLogin: async () => ({ ...LOGIN, cellNamespace: `evm-cell-${CELL}` }),
        fetchCell: async (input) => {
          url = String(input);
          return Response.json({ state: "held" }, { status: 201 });
        },
      })
    );
    assert.equal(response.status, 201);
    assert.equal(url, `http://cell.evm-cell-${CELL}.svc.cluster.local:8765/upload`);
  });

  // The stored name is data: a value that is not this cell's own must never become a hostname, and
  // the original name is no fallback because it would hide the corrupt value.
  it("refuses a stored namespace that is not the cell's own before reading bytes", async () => {
    const { request, bodyRead } = uploadRequest(await handoffToken());
    const response = await handleCloudUploadRequest(
      request,
      deps({
        findLogin: async () => ({ ...LOGIN, cellNamespace: "exo-cell-bbbbbbbbbbbbbbbb" }),
      })
    );
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "CELL_NAMESPACE_INVALID" });
    assert.equal(bodyRead(), false);
  });

  it("answers a marked non-running cell with the re-key reply before reading bytes", async () => {
    process.env.EXOMEM_TENANT_LOCK = "true";
    const retryAt = new Date("2027-01-02T03:04:05.000Z");
    const marked: ActiveCloudOAuthLogin = {
      ...LOGIN,
      cellDesiredState: "read_only",
      rekeyNewCellId: "bbbbbbbbbbbbbbbb",
      rekeyRetryAt: retryAt,
    };
    const { request, bodyRead } = uploadRequest(await handoffToken(marked));

    const response = await handleCloudUploadRequest(
      request,
      deps({ findLogin: async () => marked })
    );

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: "CELL_REKEYING",
      message: "a re-key is running, retry at 2027-01-02T03:04:05.000Z",
      retry_at: "2027-01-02T03:04:05.000Z",
    });
    assert.equal(bodyRead(), false);
  });

  it("keeps CELL_NOT_READY for an unmarked cell or with the tenant-lock switch off", async () => {
    const retryAt = new Date("2027-01-02T03:04:05.000Z");
    const marked: ActiveCloudOAuthLogin = {
      ...LOGIN,
      cellDesiredState: "read_only",
      rekeyNewCellId: "bbbbbbbbbbbbbbbb",
      rekeyRetryAt: retryAt,
    };
    const unmarked: ActiveCloudOAuthLogin = {
      ...LOGIN,
      cellDesiredState: "read_only",
      rekeyNewCellId: null,
      rekeyRetryAt: null,
    };
    const cases: Array<[string, ActiveCloudOAuthLogin, boolean]> = [
      ["unmarked with the switch on", unmarked, true],
      ["marked with the switch off", marked, false],
    ];
    for (const [name, login, locked] of cases) {
      if (locked) process.env.EXOMEM_TENANT_LOCK = "true";
      else delete process.env.EXOMEM_TENANT_LOCK;
      const { request, bodyRead } = uploadRequest(await handoffToken(login));
      const response = await handleCloudUploadRequest(
        request,
        deps({ findLogin: async () => login })
      );
      assert.equal(response.status, 503, name);
      assert.deepEqual(await response.json(), { error: "CELL_NOT_READY" }, name);
      assert.equal(bodyRead(), false, name);
    }
  });

  // An assistant's servers upload for all of its users from a few network addresses. A failed
  // handoff gets its 401 and takes nothing, and a resolved one takes only its identity limit.
  it("answers a failed handoff with its 401 and takes only the identity limit for a resolved one", async () => {
    const buckets: string[] = [];
    const takeRateLimit: CloudGatewayDependencies["takeRateLimit"] = async (rule) => {
      buckets.push(rule.scope);
      return true;
    };
    const send = async (token: string, overrides: Partial<CloudGatewayDependencies>) => {
      const { request } = uploadRequest(token);
      request.headers.set("x-real-ip", "203.0.113.9");
      return handleCloudUploadRequest(request, deps({ takeRateLimit, ...overrides }));
    };

    const { privateKey: otherKey } = generateKeyPairSync("ed25519");
    assert.equal((await send(await handoffToken(LOGIN, otherKey), {})).status, 401);
    assert.equal((await send(await handoffToken(), { findLogin: async () => null })).status, 401);
    assert.deepEqual(buckets, [], "a forged capsule and a revoked login take nothing");

    const resolved = await send(await handoffToken(), {
      fetchCell: async () => new Response("{}", { status: 200 }),
    });
    assert.equal(resolved.status, 200);
    assert.deepEqual(buckets, ["exomem:mcp:identity"]);
  });

  it("streams the body to the cell's fixed receiver with fresh origin bound to the exact ticket", async () => {
    const held = { state: "held", file: { download_url: "exomem-held:synthetic" } };
    let url = "";
    let headers = new Headers();
    let body = "";
    const { request } = uploadRequest(await handoffToken());
    const response = await handleCloudUploadRequest(
      request,
      deps({
        fetchCell: async (input, init) => {
          url = String(input);
          headers = new Headers(init?.headers);
          body = await new Response(init?.body).text();
          return Response.json(held, { status: 201 });
        },
      })
    );
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), held);
    assert.equal(url, `http://cell.exo-cell-${CELL}.svc.cluster.local:8765/upload`);
    assert.equal(
      headers.get("authorization"),
      `Bearer ${deriveCloudCellBearer(CELL_TOKEN_KEY, CELL)}`
    );
    assert.equal(headers.get("x-exomem-cloud-upload-ticket"), `exomem-upload:${NONCE}`);
    assert.equal(headers.get("content-type"), "multipart/form-data; boundary=x");
    assert.equal(body, "--x\r\n...original bytes...\r\n--x--\r\n");
    // Old-release cells read only `x-exomem-*`, so the proof and ticket go under both spellings.
    assert.equal(headers.get("x-evermatter-cloud-upload-ticket"), `exomem-upload:${NONCE}`);
    assert.equal(headers.get("x-evermatter-cloud-origin"), headers.get("x-exomem-cloud-origin"));
    const proof = await jwtVerify(headers.get("x-exomem-cloud-origin")!, publicKey, {
      issuer: RESOURCE,
      audience: "exomem-cloud-origin",
    });
    assert.equal(proof.payload.purpose, "upload");
    assert.equal(
      proof.payload.ticket_sha256,
      createHash("sha256").update(`exomem-upload:${NONCE}`).digest("hex")
    );
    assert.ok(proof.payload.exp! - proof.payload.iat! <= 60);
  });

  it("relays the save's state header and the cell's exact answer bytes, and forwards the declared length", async () => {
    // The client's served line reads both: a lost header leaves a saved file reported as a failure.
    const exact = '{"state":"saved",  "file":{"download_url":"exomem-held:synthetic"}}';
    let forwardedLength: string | null = null;
    const { request } = uploadRequest(await handoffToken());
    request.headers.set("content-length", "34");
    const response = await handleCloudUploadRequest(
      request,
      deps({
        fetchCell: async (_input, init) => {
          forwardedLength = new Headers(init?.headers).get("content-length");
          await new Response(init?.body).arrayBuffer();
          return new Response(exact, {
            status: 201,
            headers: { "content-type": "application/json", "exomem-upload-state": "saved" },
          });
        },
      })
    );
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("exomem-upload-state"), "saved");
    assert.equal(await response.text(), exact);
    assert.equal(forwardedLength, "34");
  });

  it("withholds the held handle when the login is revoked while the bytes stream", async () => {
    let lookups = 0;
    const { request } = uploadRequest(await handoffToken());
    const response = await handleCloudUploadRequest(
      request,
      deps({
        findLogin: async () => (lookups++ === 0 ? LOGIN : null),
        fetchCell: async (_input, init) => {
          await new Response(init?.body).arrayBuffer();
          return Response.json(
            { state: "held", file: { download_url: "exomem-held:x" } },
            { status: 201 }
          );
        },
      })
    );
    assert.equal(response.status, 401);
    assert.equal(JSON.stringify(await response.json()).includes("exomem-held"), false);
  });

  it("keeps the slot of a caller who left until the login check after the bytes ends", async () => {
    const check = Promise.withResolvers<null>();
    const pending: Promise<Response>[] = [];
    let checks = 0;
    const upload = async (signal: AbortSignal | undefined, last: boolean) => {
      let lookups = 0;
      const { request } = uploadRequest(await handoffToken());
      return handleCloudUploadRequest(
        signal ? new Request(request, { signal }) : request,
        deps({
          findLogin: async () => {
            if (lookups++ === 0 || last) return LOGIN;
            checks += 1;
            return check.promise;
          },
          fetchCell: async (_input, init) => {
            await new Response(init?.body).arrayBuffer();
            return Response.json({ state: "saved" }, { status: 201 });
          },
        })
      );
    };
    // One app holds at most four calls at once.
    for (let left = 1; left <= 4; left += 1) {
      const caller = new AbortController();
      // The server cancels an answer whose caller has left.
      pending.push(
        upload(caller.signal, false).then(async (response) => {
          await response.body?.cancel();
          return response;
        })
      );
      while (checks < left) await new Promise((resolve) => setTimeout(resolve, 5));
      caller.abort();
    }
    let answered = false;
    const next = upload(undefined, true).finally(() => {
      answered = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(answered, false, "the next call waits while the checks run");
    check.resolve(null);
    assert.equal((await next).status, 201);
    await Promise.all(pending);
  });

  it("relays the cell's ticket refusal but reports its bearer refusal as a gateway fault", async () => {
    const answers: Array<[object, number]> = [
      [{ code: "UPLOAD_HANDOFF_UNAVAILABLE", reason: "no usable upload handoff" }, 401],
      [{ code: "UNAUTHORIZED", reason: "missing or invalid cell credential" }, 502],
    ];
    for (const [answer, status] of answers) {
      const { request } = uploadRequest(await handoffToken());
      const response = await handleCloudUploadRequest(
        request,
        deps({ fetchCell: async () => Response.json(answer, { status: 401 }) })
      );
      assert.equal(response.status, status);
    }
  });

  it("does not exist until a cell is selected", async () => {
    const { request, bodyRead } = uploadRequest(await handoffToken());
    const response = await handleCloudUploadRequest(
      request,
      deps({ config: { ...CONFIG, uploadCells: undefined } })
    );
    assert.equal(response.status, 404);
    assert.equal(bodyRead(), false);
  });

  describe("signing key configuration", () => {
    const UNUSABLE_KEY = "unusable-key-material-4c1f";
    const env = {
      EXOMEM_CLOUD_MCP_URL: RESOURCE,
      EXOMEM_CLOUD_MCP_PATH: CONFIG.mcpPath,
      EXOMEM_CLOUD_CELL_TOKEN_KEY: CELL_TOKEN_KEY.toString("hex"),
    };

    it("loads the key without turning on a feature", () => {
      const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      const keyOnly = loadExomemCloudConfig({ ...env, EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY: pem });
      assert.equal(keyOnly.artifactSigningKey?.asymmetricKeyType, "ed25519");
      assert.equal(cloudUploadEnabled(keyOnly, CELL), false);
      assert.equal(cloudArtifactTransportEnabled(keyOnly, CELL), false);
    });

    it("reads a blank key as unset without a warning", (context) => {
      const warn = context.mock.method(console, "warn", () => undefined);
      const config = loadExomemCloudConfig({ ...env, EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY: "  " });
      assert.equal(config.artifactSigningKey, undefined);
      assert.equal(warn.mock.callCount(), 0);
    });

    it("reads an unusable key as unset while no feature needs it, and warns by variable name only on a thinning schedule", (context) => {
      const warn = context.mock.method(console, "warn", () => undefined);
      const unusable = { ...env, EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY: UNUSABLE_KEY };
      // The count is per process, and this is the only case that reaches it.
      for (let load = 1; load <= 5; load += 1) {
        assert.equal(loadExomemCloudConfig(unusable).artifactSigningKey, undefined);
      }
      // The 1st, 2nd and 4th load log; the 3rd and 5th stay quiet.
      assert.deepEqual(
        warn.mock.calls.map((call) => call.arguments),
        [1, 2, 4].map((count) => [
          {
            event: "exomem_cloud_artifact_signing_key_invalid",
            variable: "EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY",
            count,
          },
        ])
      );
      assert.equal(JSON.stringify(warn.mock.calls).includes(UNUSABLE_KEY), false);
    });

    it("fails the configuration for an unusable key once a feature needs it, without echoing it", (context) => {
      const warn = context.mock.method(console, "warn", () => undefined);
      assert.throws(
        () =>
          loadExomemCloudConfig({
            ...env,
            EXOMEM_CLOUD_UPLOAD_ENABLED: "true",
            EXOMEM_CLOUD_UPLOAD_CELL_IDS: JSON.stringify([CELL]),
            EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY: UNUSABLE_KEY,
          }),
        (error: Error) =>
          error.message.includes("EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY") &&
          !error.message.includes(UNUSABLE_KEY)
      );
      assert.equal(warn.mock.callCount(), 0);
    });
  });

  it("selects every cell for uploads only for the exact value true, with the list ignored", () => {
    // Catches a switch that reads as on for a near miss, which would widen upload authority to every tenant.
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const env = {
      EXOMEM_CLOUD_MCP_URL: RESOURCE,
      EXOMEM_CLOUD_MCP_PATH: CONFIG.mcpPath,
      EXOMEM_CLOUD_CELL_TOKEN_KEY: CELL_TOKEN_KEY.toString("hex"),
      EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY: pem,
      EXOMEM_CLOUD_UPLOAD_ENABLED: "true",
      EXOMEM_CLOUD_UPLOAD_CELL_IDS: "[]",
    };
    const everywhere = loadExomemCloudConfig({ ...env, EXOMEM_CLOUD_UPLOAD_ALL_CELLS: "true" });
    assert.equal(cloudUploadsConfigured(everywhere), true);
    assert.equal(cloudUploadEnabled(everywhere, "bbbbbbbbbbbbbbbb"), true);
    for (const nearMiss of ["True", "1", " true", ""]) {
      const config = loadExomemCloudConfig({ ...env, EXOMEM_CLOUD_UPLOAD_ALL_CELLS: nearMiss });
      assert.equal(cloudUploadsConfigured(config), false, nearMiss);
      assert.equal(cloudUploadEnabled(config, "bbbbbbbbbbbbbbbb"), false, nearMiss);
    }
  });

  it("selects upload cells and artifact cells independently", () => {
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const env = {
      EXOMEM_CLOUD_MCP_URL: RESOURCE,
      EXOMEM_CLOUD_MCP_PATH: CONFIG.mcpPath,
      EXOMEM_CLOUD_CELL_TOKEN_KEY: CELL_TOKEN_KEY.toString("hex"),
      EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY: pem,
    };
    const transport = loadExomemCloudConfig({
      ...env,
      EXOMEM_CLOUD_ARTIFACT_TRANSPORT_ENABLED: "true",
      EXOMEM_CLOUD_ARTIFACT_CELL_IDS: JSON.stringify([CELL]),
      EXOMEM_CLOUD_UPLOAD_CELL_IDS: JSON.stringify([CELL]),
    });
    assert.equal(
      transport.uploadCells,
      undefined,
      "artifact transport alone never enables uploads"
    );
    const uploads = loadExomemCloudConfig({
      ...env,
      EXOMEM_CLOUD_UPLOAD_ENABLED: "true",
      EXOMEM_CLOUD_UPLOAD_CELL_IDS: JSON.stringify([CELL]),
    });
    assert.equal(uploads.uploadCells?.has(CELL), true);
    assert.equal(uploads.artifactCells, undefined);
    assert.throws(
      () => loadExomemCloudConfig({ ...env, EXOMEM_CLOUD_UPLOAD_ENABLED: "true" }),
      /EXOMEM_CLOUD_UPLOAD_CELL_IDS/
    );
  });
});
