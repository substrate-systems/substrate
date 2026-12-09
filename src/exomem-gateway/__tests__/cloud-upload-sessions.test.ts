import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { jwtVerify } from "jose";
import { deriveCloudCellBearer } from "../../lib/exomem-hosted/cloud-cell-bearer";
import type { ExomemCloudConfig } from "../../lib/exomem-hosted/cloud-config";
import type { ActiveCloudOAuthLogin } from "../../lib/exomem-hosted/cloud-oauth";
import {
  handleCloudMcpRequest,
  handleCloudUploadExchangeRequest,
  handleCloudUploadSessionCreateRequest,
  handleCloudUploadSessionRequest,
  resetCloudGatewayConcurrencyForTests,
  type CloudGatewayDependencies,
} from "../cloud-handler";
import { signCloudUploadRoute, signCloudUploadSession } from "../cloud-origin";
import { testUpstream } from "./upstream-fixture";

// add-cloud-upload-sessions: the gateway half of resumable upload sessions and
// the claim exchange. The cell half is proved in the Exomem repository; both
// sides' tests load the same wire contract, copied at contracts/.
const CONTRACT = JSON.parse(
  readFileSync(resolve(process.cwd(), "contracts/cloud-upload-sessions-v1.json"), "utf8")
) as {
  session_id_pattern: string;
  envelopes: Array<{ envelope_prefix: string; ticket_prefix: string; routes: string[] }>;
  proofs: {
    common_fields: string[];
    purposes: Record<string, { fields: string[] }>;
  };
  session_capsule: { audience: string; max_lifetime_seconds: number; fields: string[] };
  limits: { patch_declared_body_max_bytes: number };
};

const CELL = "aaaaaaaaaaaaaaaa";
const OTHER_CELL = "bbbbbbbbbbbbbbbb";
const RESOURCE = "https://cloud.example.test/mcp/v1";
const CELL_TOKEN_KEY = Buffer.alloc(32, 7);
const NONCE = "ab".repeat(32);
const SESSION_ID = "0".repeat(31) + "1";
const OTHER_SESSION_ID = "0".repeat(31) + "2";
const CELL_SECRET = "cell-Secret_value-01";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const CONFIG: ExomemCloudConfig = {
  mcpUrl: RESOURCE,
  acceptedResources: [RESOURCE],
  mcpPath: "/api/exomem/cloud/mcp/v1",
  cellTokenKey: CELL_TOKEN_KEY,
  artifactSigningKey: privateKey,
  uploadCells: new Set([CELL]),
  uploadSessionsEnabled: true,
};
const LOGIN: ActiveCloudOAuthLogin = {
  familyId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  grantId: "1d4f6a2e-5b3c-4e7d-8f9a-0b1c2d3e4f5a",
  userId: "3c2b1a09-8f7e-4d6c-9b5a-4f3e2d1c0b9a",
  tenantId: "6f1c1b7e-2a4b-4c55-9d8e-0a1b2c3d4e5f",
  clientId: "https://client.example.test/oauth/metadata.json",
  resource: RESOURCE,
  cellId: CELL,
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

function envelopePrefix(ticketPrefix: string): string {
  const envelope = CONTRACT.envelopes.find((entry) => entry.ticket_prefix === ticketPrefix);
  assert.ok(envelope, `the contract names no envelope for ${ticketPrefix}`);
  return envelope.envelope_prefix;
}

/** A handoff token for one of the contract's session envelope kinds. */
async function handoffToken(
  kind: "resumable" | "claim",
  login = LOGIN,
  key = privateKey
): Promise<string> {
  const capsule = await signCloudUploadRoute(login, key);
  const hex = Buffer.from(capsule, "ascii").toString("hex");
  return `${envelopePrefix(`exomem-upload-${kind}:`)}${hex}:${NONCE}`;
}

/** The composite secret a created session returns: hex capsule, then the cell's. */
async function compositeSecret(
  login = LOGIN,
  sessionId = SESSION_ID,
  key = privateKey
): Promise<string> {
  const capsule = await signCloudUploadSession(login, sessionId, key);
  return `${Buffer.from(capsule, "ascii").toString("hex")}:${CELL_SECRET}`;
}

function createRequest(token: string): Request {
  return new Request("http://gateway.invalid/upload/sessions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "tus-resumable": "1.0.0",
      "upload-length": "42",
      "upload-metadata": "filename Zm9vLmpwZw==",
    },
  });
}

function exchangeRequest(token: string): Request {
  return new Request("http://gateway.invalid/upload/exchange", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
}

type SessionRequestOptions = {
  method?: string;
  sessionId?: string;
  headers?: Record<string, string>;
  body?: ReadableStream<Uint8Array>;
};

/** A session request whose body records whether anything pulled it. */
function sessionRequest(
  secret: string,
  options: SessionRequestOptions = {}
): { request: Request; bodyRead: () => boolean } {
  const method = options.method ?? "HEAD";
  let pulled = false;
  let body = options.body;
  if (method === "PATCH" && body === undefined) {
    body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true;
          controller.enqueue(new TextEncoder().encode("part bytes"));
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );
  }
  const request = new Request(
    `http://gateway.invalid/upload/sessions/${options.sessionId ?? SESSION_ID}`,
    {
      method,
      headers: { "exomem-upload-secret": secret, ...options.headers },
      body,
      duplex: "half",
    } as RequestInit
  );
  return { request, bodyRead: () => pulled };
}

function deps(overrides: Partial<CloudGatewayDependencies> = {}): CloudGatewayDependencies {
  return {
    upstream: testUpstream(),
    config: CONFIG,
    findLogin: async () => LOGIN,
    takeRateLimit: async () => true,
    fetchCell: async () => assert.fail("the cell was contacted"),
    serviceNoticeHeader: async () => null,
    ...overrides,
  };
}

describe("Cloud upload sessions at the gateway", () => {
  beforeEach(() => resetCloudGatewayConcurrencyForTests());

  it("creates the session at the cell and returns a composite secret whose capsule holds exactly the contract's fields", async () => {
    let url = "";
    let headers = new Headers();
    const response = await handleCloudUploadSessionCreateRequest(
      createRequest(await handoffToken("resumable")),
      deps({
        fetchCell: async (input, init) => {
          url = String(input);
          headers = new Headers(init?.headers);
          return new Response(null, {
            status: 201,
            headers: {
              "tus-resumable": "1.0.0",
              "upload-expires": "Wed, 01 Jul 2026 00:00:00 GMT",
              location: `/upload/sessions/${SESSION_ID}`,
              "exomem-upload-secret": CELL_SECRET,
            },
          });
        },
      })
    );

    assert.equal(response.status, 201);
    assert.equal(url, `http://cell.exo-cell-${CELL}.svc.cluster.local:8765/upload/sessions`);
    assert.equal(
      headers.get("authorization"),
      `Bearer ${deriveCloudCellBearer(CELL_TOKEN_KEY, CELL)}`
    );
    assert.equal(headers.get("x-exomem-cloud-upload-ticket"), `exomem-upload-resumable:${NONCE}`);
    assert.equal(headers.get("tus-resumable"), "1.0.0");
    assert.equal(headers.get("upload-length"), "42");
    assert.equal(headers.get("upload-metadata"), "filename Zm9vLmpwZw==");
    const proof = await jwtVerify(headers.get("x-exomem-cloud-origin")!, publicKey, {
      issuer: RESOURCE,
      audience: "exomem-cloud-origin",
    });
    assert.equal(proof.payload.purpose, "upload");
    assert.equal(
      proof.payload.ticket_sha256,
      createHash("sha256").update(`exomem-upload-resumable:${NONCE}`).digest("hex")
    );

    const secret = response.headers.get("exomem-upload-secret")!;
    const colon = secret.indexOf(":");
    assert.ok(colon > 0, "the composite secret is not joined by a colon");
    assert.equal(secret.slice(colon + 1), CELL_SECRET, "the right half is the cell's secret");
    const capsule = Buffer.from(secret.slice(0, colon), "hex").toString("ascii");
    const { payload } = await jwtVerify(capsule, publicKey, {
      issuer: RESOURCE,
      audience: CONTRACT.session_capsule.audience,
    });
    assert.deepEqual(
      Object.keys(payload).sort(),
      [...CONTRACT.session_capsule.fields].sort(),
      "the capsule holds exactly the contract's fields"
    );
    assert.equal(payload.session_id, SESSION_ID);
    assert.equal(payload.cell_id, CELL);
    assert.equal(payload.tenant_id, LOGIN.tenantId);
    assert.ok(payload.exp! - payload.iat! <= CONTRACT.session_capsule.max_lifetime_seconds);
    // The caller gets the gateway's path on its own resource origin, not the cell's.
    assert.equal(
      response.headers.get("location"),
      `https://cloud.example.test/upload/sessions/${SESSION_ID}`
    );
  });

  it("relays only the contract's create headers to the cell, never the caller's own", async () => {
    let headers = new Headers();
    const request = createRequest(await handoffToken("resumable"));
    request.headers.set("cookie", "session=caller-cookie");
    request.headers.set("x-forwarded-proto", "https");
    await handleCloudUploadSessionCreateRequest(
      request,
      deps({
        fetchCell: async (_input, init) => {
          headers = new Headers(init?.headers);
          return new Response(null, {
            status: 201,
            headers: {
              location: `/upload/sessions/${SESSION_ID}`,
              "exomem-upload-secret": CELL_SECRET,
            },
          });
        },
      })
    );
    assert.equal(headers.get("cookie"), null);
    assert.equal(headers.get("x-forwarded-proto"), null);
  });

  it("refuses a session request whose capsule names another session, another cell, or a login that changed, before the cell", async () => {
    const { privateKey: otherKey } = generateKeyPairSync("ed25519");
    const cases: Array<[string, () => Promise<string>, Partial<CloudGatewayDependencies>, string]> =
      [
        ["another session's path", () => compositeSecret(), {}, OTHER_SESSION_ID],
        [
          "another cell's capsule",
          () => compositeSecret({ ...LOGIN, cellId: OTHER_CELL }),
          {},
          SESSION_ID,
        ],
        ["a revoked login", () => compositeSecret(), { findLogin: async () => null }, SESSION_ID],
        [
          "a moved login",
          () => compositeSecret(),
          { findLogin: async () => ({ ...LOGIN, cellId: OTHER_CELL }) },
          SESSION_ID,
        ],
        [
          "a capsule from another signer",
          () => compositeSecret(LOGIN, SESSION_ID, otherKey),
          {},
          SESSION_ID,
        ],
      ];
    for (const [name, secret, overrides, sessionId] of cases) {
      const { request } = sessionRequest(await secret(), { sessionId });
      const response = await handleCloudUploadSessionRequest(request, deps(overrides));
      assert.equal(response.status, 401, name);
    }
  });

  it("refuses a malformed composite secret before the cell", async () => {
    const cases = ["cell-Secret_value-01", "not-lower-hex:secret", "AABBCC:secret", "aabb:"];
    for (const secret of cases) {
      const { request } = sessionRequest(secret);
      const response = await handleCloudUploadSessionRequest(request, deps());
      assert.equal(response.status, 401, secret);
    }
    // No secret header at all is refused the same way.
    const bare = new Request(`http://gateway.invalid/upload/sessions/${SESSION_ID}`, {
      method: "HEAD",
    });
    assert.equal((await handleCloudUploadSessionRequest(bare, deps())).status, 401);
  });

  it("refuses a declared part over the contract's cap with 413 and never reads the body", async () => {
    const { request, bodyRead } = sessionRequest(await compositeSecret(), {
      method: "PATCH",
      headers: {
        "content-type": "application/offset+octet-stream",
        "upload-offset": "0",
        "content-length": String(CONTRACT.limits.patch_declared_body_max_bytes + 1),
      },
    });
    const response = await handleCloudUploadSessionRequest(request, deps());
    assert.equal(response.status, 413);
    assert.equal(bodyRead(), false);
  });

  it("streams a part to the cell: the cell sees a chunk before the client finishes", async () => {
    const firstChunk = new TextEncoder().encode("first chunk, ");
    const secondChunk = new TextEncoder().encode("second chunk");
    let sendSecond: () => void = () => assert.fail("the body never pulled");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(firstChunk);
        sendSecond = () => {
          controller.enqueue(secondChunk);
          controller.close();
        };
      },
    });
    let cellReadFirst!: () => void;
    const firstRead = new Promise<void>((resolve) => {
      cellReadFirst = resolve;
    });
    const pending = handleCloudUploadSessionRequest(
      new Request(`http://gateway.invalid/upload/sessions/${SESSION_ID}`, {
        method: "PATCH",
        headers: {
          "exomem-upload-secret": await compositeSecret(),
          "content-type": "application/offset+octet-stream",
          "upload-offset": "0",
          "tus-resumable": "1.0.0",
        },
        body,
        duplex: "half",
      } as RequestInit),
      deps({
        fetchCell: async (_input, init) => {
          const reader = new Response(init?.body).body!.getReader();
          const first = await reader.read();
          assert.deepEqual(first.value, firstChunk);
          cellReadFirst();
          const second = await reader.read();
          assert.deepEqual(second.value, secondChunk);
          return new Response(null, { status: 204, headers: { "upload-offset": "27" } });
        },
      })
    );
    await firstRead;
    // The cell read the first chunk while the client had not yet sent the second.
    sendSecond();
    const response = await pending;
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("upload-offset"), "27");
  });

  it("forwards only the cell's secret half; the capsule never reaches the cell", async () => {
    let headers = new Headers();
    const secret = await compositeSecret();
    const { request } = sessionRequest(secret, {
      method: "PATCH",
      headers: {
        "content-type": "application/offset+octet-stream",
        "upload-offset": "0",
        "tus-resumable": "1.0.0",
      },
    });
    const response = await handleCloudUploadSessionRequest(
      request,
      deps({
        fetchCell: async (_input, init) => {
          headers = new Headers(init?.headers);
          await new Response(init?.body).arrayBuffer();
          return new Response(null, { status: 204 });
        },
      })
    );
    assert.equal(response.status, 204);
    assert.equal(headers.get("exomem-upload-secret"), CELL_SECRET);
    const proof = await jwtVerify(headers.get("x-exomem-cloud-origin")!, publicKey, {
      issuer: RESOURCE,
      audience: "exomem-cloud-origin",
    });
    assert.equal(proof.payload.purpose, "upload-session");
    assert.equal(proof.payload.session_id, SESSION_ID);
    assert.equal(headers.get("x-exomem-cloud-upload-ticket"), null, "no ticket on a part");
  });

  it("binds a proof's payload keys to the contract's fields for each new purpose", async () => {
    const seen: Record<string, unknown> = {};
    const capture =
      (purpose: string): CloudGatewayDependencies["fetchCell"] =>
      async (_input, init) => {
        const headers = new Headers(init?.headers);
        const proof = await jwtVerify(headers.get("x-exomem-cloud-origin")!, publicKey, {
          issuer: RESOURCE,
          audience: "exomem-cloud-origin",
        });
        seen[purpose] = Object.keys(proof.payload);
        return purpose === "upload-session"
          ? new Response(null, { status: 204 })
          : new Response("{}", { status: 200 });
      };

    const { request } = sessionRequest(await compositeSecret(), { method: "HEAD" });
    await handleCloudUploadSessionRequest(request, deps({ fetchCell: capture("upload-session") }));
    await handleCloudUploadExchangeRequest(
      exchangeRequest(await handoffToken("claim")),
      deps({ fetchCell: capture("upload-exchange") })
    );

    for (const purpose of ["upload-session", "upload-exchange"]) {
      assert.deepEqual(
        (seen[purpose] as string[]).sort(),
        [...CONTRACT.proofs.common_fields, ...CONTRACT.proofs.purposes[purpose].fields].sort(),
        purpose
      );
    }
  });

  it("relays a claim to the exchange with a fresh route capsule and a proof bound to the claim", async () => {
    let url = "";
    let headers = new Headers();
    const response = await handleCloudUploadExchangeRequest(
      exchangeRequest(await handoffToken("claim")),
      deps({
        fetchCell: async (input, init) => {
          url = String(input);
          headers = new Headers(init?.headers);
          return new Response("{}", {
            status: 200,
            headers: {
              "content-type": "application/json",
              "exomem-upload-token": "minted-ticket-value",
              "exomem-upload-kind": "single",
              location: "/upload",
              "x-exomem-internal": "never relayed",
            },
          });
        },
      })
    );

    assert.equal(response.status, 200);
    assert.equal(url, `http://cell.exo-cell-${CELL}.svc.cluster.local:8765/upload/exchange`);
    assert.equal(headers.get("x-exomem-cloud-upload-ticket"), `exomem-upload-claim:${NONCE}`);
    const proof = await jwtVerify(headers.get("x-exomem-cloud-origin")!, publicKey, {
      issuer: RESOURCE,
      audience: "exomem-cloud-origin",
    });
    assert.equal(proof.payload.purpose, "upload-exchange");
    assert.equal(
      proof.payload.claim_sha256,
      createHash("sha256").update(`exomem-upload-claim:${NONCE}`).digest("hex")
    );
    const route = await jwtVerify(headers.get("x-exomem-cloud-upload-route")!, publicKey, {
      issuer: RESOURCE,
      audience: "exomem-cloud-upload-route",
    });
    assert.equal(route.payload.upload_url, "https://cloud.example.test/upload");
    assert.equal(route.payload.family_id, LOGIN.familyId);

    // Only the contract's answer headers come back; the cell's x- prefixed
    // internals and the bare token header prefix do too, the rest does not.
    assert.equal(response.headers.get("exomem-upload-token"), "minted-ticket-value");
    assert.equal(response.headers.get("exomem-upload-kind"), "single");
    assert.equal(response.headers.get("location"), "/upload");
    assert.equal(response.headers.get("x-exomem-internal"), null);
  });

  it("accepts only each route's own envelope kind", async () => {
    const claimOnCreate = await handleCloudUploadSessionCreateRequest(
      createRequest(await handoffToken("claim")),
      deps()
    );
    assert.equal(claimOnCreate.status, 401);
    const resumableOnExchange = await handleCloudUploadExchangeRequest(
      exchangeRequest(await handoffToken("resumable")),
      deps()
    );
    assert.equal(resumableOnExchange.status, 401);
    // A plain upload envelope is no session credential either.
    const capsule = await signCloudUploadRoute(LOGIN, privateKey);
    const plain = `exomem-cloud-upload:v1:${Buffer.from(capsule, "ascii").toString("hex")}:${NONCE}`;
    assert.equal(
      (await handleCloudUploadSessionCreateRequest(createRequest(plain), deps())).status,
      401
    );
  });

  it("answers 429 for a session request from a full session pool while an MCP request is still admitted", async () => {
    let openCell!: () => void;
    const cellOpened = new Promise<void>((resolve) => {
      openCell = resolve;
    });
    let releaseCell!: (response: Response) => void;
    const cellGate = new Promise<Response>((resolve) => {
      releaseCell = resolve;
    });
    const sessionDeps = deps({
      maxUploadSessions: 1,
      fetchCell: async () => {
        openCell();
        return cellGate;
      },
    });
    const { request: first } = sessionRequest(await compositeSecret(), {
      method: "PATCH",
      headers: { "content-type": "application/offset+octet-stream", "upload-offset": "0" },
    });
    const occupied = handleCloudUploadSessionRequest(first, sessionDeps);
    await cellOpened;

    const { request: second } = sessionRequest(await compositeSecret(), { method: "HEAD" });
    assert.equal((await handleCloudUploadSessionRequest(second, sessionDeps)).status, 429);

    const mcp = await handleCloudMcpRequest(
      new Request("http://gateway.invalid/api/exomem/cloud/mcp/v1", {
        method: "POST",
        headers: { authorization: `Bearer ${"a".repeat(43)}` },
        body: "{}",
      }),
      deps({
        findAccessToken: async () => ({ ...LOGIN, scopes: ["exomem.read", "exomem.write"] }),
        recordAppUse: async () => undefined,
        fetchCell: async () => new Response("ok"),
      })
    );
    assert.notEqual(mcp.status, 429, "the full session pool refused an MCP call");

    releaseCell(new Response(null, { status: 204 }));
    assert.equal((await occupied).status, 204);
  });

  it("does not exist while the switch is off", async () => {
    const off = deps({ config: { ...CONFIG, uploadSessionsEnabled: false } });
    const cases: Array<Promise<Response>> = [
      handleCloudUploadSessionCreateRequest(createRequest(await handoffToken("resumable")), off),
      handleCloudUploadSessionRequest(
        sessionRequest(await compositeSecret(), { method: "PATCH" }).request,
        off
      ),
      handleCloudUploadExchangeRequest(exchangeRequest(await handoffToken("claim")), off),
    ];
    for (const pending of cases) {
      assert.equal((await pending).status, 404);
    }
  });
});
