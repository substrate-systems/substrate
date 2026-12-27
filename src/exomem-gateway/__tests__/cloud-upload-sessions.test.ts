import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { resolve } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { jwtVerify } from "jose";
import { fetch as undiciFetch } from "undici";
import { deriveCloudCellBearer } from "../../lib/exomem-hosted/cloud-cell-bearer";
import type { ExomemCloudConfig } from "../../lib/exomem-hosted/cloud-config";
import type { ActiveCloudOAuthLogin } from "../../lib/exomem-hosted/cloud-oauth";
import {
  handleCloudMcpRequest,
  handleCloudUploadRequest,
  handleCloudUploadSessionCreateRequest,
  handleCloudUploadSessionRequest,
  handleCloudUploadSessionSenderRequest,
  resetCloudGatewayConcurrencyForTests,
  type CloudGatewayDependencies,
} from "../cloud-handler";
import {
  CLOUD_SESSION_ID_PATTERN,
  CLOUD_UPLOAD_CELL_ANSWER_MAX_BYTES,
  CLOUD_UPLOAD_CELL_REFUSAL_HEADER,
  CLOUD_UPLOAD_ENVELOPES,
  CLOUD_UPLOAD_PATCH_MAX_BYTES,
  CLOUD_UPLOAD_PATH,
  CLOUD_UPLOAD_SESSION_AUTHORITY_ENDED,
  CLOUD_UPLOAD_SESSION_GONE,
  CLOUD_UPLOAD_SESSION_GONE_STATUSES,
  CLOUD_UPLOAD_SESSION_METHODS,
  CLOUD_UPLOAD_SESSION_REFUSAL_HEADER,
  CLOUD_UPLOAD_SESSION_SECRET_HEADER,
  CLOUD_UPLOAD_SESSION_SENDER_METHODS,
  CLOUD_UPLOAD_SESSION_SENDER_PATH,
  CLOUD_UPLOAD_SESSIONS_PATH,
  CLOUD_UPLOAD_STATE_HEADER,
  CLOUD_UPLOAD_TUS_RELAYED_HEADERS,
  signCloudUploadRoute,
  signCloudUploadSession,
} from "../cloud-origin";
import { createGatewayServer } from "../server";
import { testUpstream } from "./upstream-fixture";

// add-cloud-upload-sessions: the gateway half of resumable upload sessions.
// The cell half is proved in the Exomem repository; both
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
  session_authority_ended: { status: number; header: string; code: string };
  session_gone: { status: number[]; header: string; code: string; cell_header: string };
  limits: { patch_declared_body_max_bytes: number; cell_answer_max_bytes: number };
  paths: { create: string; sender: string; session: string };
  methods: { session: string[]; sender: string[] };
  headers: { session_secret: string; cell_refusal: string; tus_relayed: string[] };
  relay: { state_header: string };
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

function envelopePrefix(ticketPrefix: string): string {
  const envelope = CONTRACT.envelopes.find((entry) => entry.ticket_prefix === ticketPrefix);
  assert.ok(envelope, `the contract names no envelope for ${ticketPrefix}`);
  return envelope.envelope_prefix;
}

// The cell ticket a save's one-request handoff carries; a save-bound session opens with it.
const SAVE_BOUND_TICKET_PREFIX = "exomem-upload:";

/** A handoff token for the contract's envelope of this ticket kind, resumable unless named. */
async function handoffToken(ticketPrefix = "exomem-upload-resumable:"): Promise<string> {
  const capsule = await signCloudUploadRoute(LOGIN, privateKey);
  const hex = Buffer.from(capsule, "ascii").toString("hex");
  return `${envelopePrefix(ticketPrefix)}${hex}:${NONCE}`;
}

/** A one-request save to /upload with an empty multipart body. */
function uploadRequest(token: string): Request {
  return new Request("http://gateway.invalid/upload", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "multipart/form-data; boundary=x",
    },
    body: "--x--\r\n",
  });
}

function senderRequest(token: string): Request {
  return new Request("http://gateway.invalid/upload/sessions/sender", {
    headers: { authorization: `Bearer ${token}`, cookie: "caller_cookie=secret" },
  });
}

/** Both of the D9 refusal headers under both spellings, as a misbehaving cell might send them. */
const CELL_REFUSAL_HEADERS = {
  "exomem-upload-refusal": "UPLOAD_SESSION_AUTHORITY_ENDED",
  "evermatter-upload-refusal": "UPLOAD_SESSION_AUTHORITY_ENDED",
  "exomem-upload-cell-refusal": "UPLOAD_SESSION_GONE",
  "evermatter-upload-cell-refusal": "UPLOAD_SESSION_GONE",
};

/** Which of those four headers an answer carries, with their values. */
function refusalHeadersOf(response: Response): Record<string, string> {
  return Object.fromEntries(
    Object.keys(CELL_REFUSAL_HEADERS).flatMap((name) => {
      const value = response.headers.get(name);
      return value === null ? [] : [[name, value]];
    })
  );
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
    uploadLoginEnded: async () => false,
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
      createRequest(await handoffToken()),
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
    // Relative: clients join it to the base URL they called.
    assert.equal(response.headers.get("location"), `/upload/sessions/${SESSION_ID}`);
  });

  // A cell that cellctl placed under the new name is reached there, not under the original name.
  it("creates the session in the namespace cellctl stored for the cell", async () => {
    let url = "";
    const response = await handleCloudUploadSessionCreateRequest(
      createRequest(await handoffToken()),
      deps({
        findLogin: async () => ({ ...LOGIN, cellNamespace: `evm-cell-${CELL}` }),
        fetchCell: async (input) => {
          url = String(input);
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
    assert.equal(url, `http://cell.evm-cell-${CELL}.svc.cluster.local:8765/upload/sessions`);
  });

  it("relays only the contract's create headers to the cell, never the caller's own", async () => {
    let headers = new Headers();
    let body: unknown = "unset";
    const request = createRequest(await handoffToken());
    request.headers.set("cookie", "session=caller-cookie");
    request.headers.set("x-forwarded-proto", "https");
    await handleCloudUploadSessionCreateRequest(
      request,
      deps({
        fetchCell: async (_input, init) => {
          headers = new Headers(init?.headers);
          body = init?.body;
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
    // The cell serves no creation-with-upload, so the create carries no body.
    assert.equal(body, undefined);
  });

  it("opens a session from a save-bound upload envelope, with an upload proof bound to its full ticket", async () => {
    const ticket = SAVE_BOUND_TICKET_PREFIX + NONCE;
    const response = await handleCloudUploadSessionCreateRequest(
      createRequest(await handoffToken(SAVE_BOUND_TICKET_PREFIX)),
      deps({
        fetchCell: async (input, init) => {
          assert.equal(new URL(String(input)).pathname, CONTRACT.paths.create);
          const headers = new Headers(init?.headers);
          assert.equal(headers.get("x-exomem-cloud-upload-ticket"), ticket);
          const { payload } = await jwtVerify(headers.get("x-exomem-cloud-origin")!, publicKey, {
            issuer: RESOURCE,
            audience: "exomem-cloud-origin",
          });
          assert.equal(payload.purpose, "upload");
          assert.equal(payload.ticket_sha256, createHash("sha256").update(ticket).digest("hex"));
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
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("location"), `/upload/sessions/${SESSION_ID}`);
    // The session it opened answers its next request through the gateway.
    const secret = response.headers.get("evermatter-upload-secret")!;
    const { request } = sessionRequest(secret, { method: "HEAD" });
    const head = await handleCloudUploadSessionRequest(
      request,
      deps({
        fetchCell: async () =>
          new Response(null, { status: 200, headers: { "upload-offset": "0" } }),
      })
    );
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("upload-offset"), "0");
  });

  it("fetches the sender with an upload-sender proof and no ticket, and relays its exact bytes", async () => {
    // Bytes a re-encoding would change: a non-ASCII letter, a CRLF and no final newline.
    const sender = Buffer.from("#evermatter\r\nprintf 'café\\n'", "utf8");
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const response = await handleCloudUploadSessionSenderRequest(
      senderRequest(await handoffToken(SAVE_BOUND_TICKET_PREFIX)),
      deps({
        fetchCell: async (input, init) => {
          calls.push({ url: String(input), init });
          return new Response(sender, {
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "max-age=3600",
            },
          });
        },
      })
    );

    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    assert.equal(new URL(url).pathname, CONTRACT.paths.sender);
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.body, undefined);
    const headers = new Headers(init?.headers);
    assert.equal(
      headers.get("authorization"),
      `Bearer ${deriveCloudCellBearer(CELL_TOKEN_KEY, CELL)}`
    );
    assert.equal(headers.get("cookie"), null);
    // The sender's bytes do not depend on the ticket, so no ticket travels on this read.
    assert.equal(headers.get("x-exomem-cloud-upload-ticket"), null);
    assert.equal(headers.get("x-evermatter-cloud-upload-ticket"), null);
    const { payload } = await jwtVerify(headers.get("x-evermatter-cloud-origin")!, publicKey, {
      issuer: RESOURCE,
      audience: "exomem-cloud-origin",
    });
    assert.equal(payload.purpose, "upload-sender");
    assert.equal(payload.resource, RESOURCE);
    assert.deepEqual(
      Object.keys(payload).sort(),
      [
        ...CONTRACT.proofs.common_fields,
        ...CONTRACT.proofs.purposes["upload-sender"].fields,
      ].sort(),
      "the proof binds no ticket"
    );

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), sender);
  });

  it("refuses a sender fetch without an upload envelope before looking up a login", async () => {
    const response = await handleCloudUploadSessionSenderRequest(
      new Request("http://gateway.invalid/upload/sessions/sender"),
      deps({ findLogin: async () => assert.fail("the login was looked up without a ticket") })
    );
    assert.equal(response.status, 401);
  });

  it("answers a cell's 401 on the sender as a gateway fault, never as the client's dead handoff", async () => {
    // No ticket reaches the cell, so its 401 can only refuse the gateway's proof,
    // as a cell from before the upload-sender proof does.
    const response = await handleCloudUploadSessionSenderRequest(
      senderRequest(await handoffToken(SAVE_BOUND_TICKET_PREFIX)),
      deps({
        fetchCell: async () =>
          Response.json({ code: "UPLOAD_HANDOFF_UNAVAILABLE" }, { status: 401 }),
      })
    );
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "CELL_AUTH_MISMATCH" });
  });

  it("relays a busy sender answer with the cell's wait and answers any other cell failure as a gateway fault", async () => {
    const cases: Array<[number, Record<string, string>, number, string | null]> = [
      [429, { "retry-after": "7" }, 429, "7"],
      [503, { "retry-after": "30" }, 503, "30"],
      [500, {}, 502, null],
      [418, { "retry-after": "7" }, 502, null],
    ];
    for (const [cellStatus, cellHeaders, status, retryAfter] of cases) {
      const response = await handleCloudUploadSessionSenderRequest(
        senderRequest(await handoffToken(SAVE_BOUND_TICKET_PREFIX)),
        deps({
          fetchCell: async () =>
            Response.json({ code: "BUSY" }, { status: cellStatus, headers: cellHeaders }),
        })
      );
      assert.equal(response.status, status, `cell ${cellStatus}`);
      assert.equal(response.headers.get("retry-after"), retryAfter, `cell ${cellStatus}`);
      assert.deepEqual(await response.json(), { error: "UPLOAD_SENDER_UNAVAILABLE" });
    }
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
        [
          "a login whose admission failed",
          () => compositeSecret(),
          { findLogin: async () => null },
          SESSION_ID,
        ],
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
      assert.equal(response.headers.get("evermatter-upload-refusal"), null, name);
    }
  });

  it("marks the authority as ended on HEAD for a verified expired capsule", async () => {
    const capsule = await signCloudUploadSession(LOGIN, SESSION_ID, privateKey, 1_000);
    const { request } = sessionRequest(
      `${Buffer.from(capsule, "ascii").toString("hex")}:${CELL_SECRET}`
    );
    const response = await handleCloudUploadSessionRequest(
      request,
      deps({ findLogin: async () => assert.fail("an expired session cannot use a login") })
    );
    const refusal = CONTRACT.session_authority_ended;
    assert.equal(response.status, refusal.status);
    assert.equal(response.headers.get("evermatter-upload-refusal"), refusal.code);
    assert.equal(response.headers.get(refusal.header), refusal.code);
  });

  it("marks the authority as ended on HEAD for a login confirmed ended by the gateway", async () => {
    const { request } = sessionRequest(await compositeSecret());
    const response = await handleCloudUploadSessionRequest(
      request,
      deps({
        findLogin: async () => null,
        uploadLoginEnded: async ({ familyId, grantId, resource }) =>
          familyId === LOGIN.familyId && grantId === LOGIN.grantId && resource === RESOURCE,
      })
    );
    const refusal = CONTRACT.session_authority_ended;
    assert.equal(response.status, refusal.status);
    assert.equal(response.headers.get(refusal.header), refusal.code);
  });

  it("keeps a temporary cell authentication failure separate from a dead session authority", async () => {
    const { request } = sessionRequest(await compositeSecret());
    const response = await handleCloudUploadSessionRequest(
      request,
      deps({
        fetchCell: async () =>
          new Response(null, {
            status: 401,
            headers: { "evermatter-upload-refusal": "UPLOAD_SESSION_AUTHORITY_ENDED" },
          }),
      })
    );
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "CELL_AUTH_MISMATCH" });
    assert.equal(response.headers.get("evermatter-upload-refusal"), null);
  });

  it("marks a session the cell itself reports gone, on HEAD, under either spelling of the cell's mark", async () => {
    const gone = CONTRACT.session_gone;
    const cases: Array<[number, Record<string, string>]> = [
      [404, { [gone.cell_header]: gone.code }],
      [404, { [`evermatter-${gone.cell_header.slice("exomem-".length)}`]: gone.code }],
      [410, { [gone.cell_header]: gone.code }],
    ];
    for (const [status, mark] of cases) {
      const { request } = sessionRequest(await compositeSecret(), { method: "HEAD" });
      const response = await handleCloudUploadSessionRequest(
        request,
        deps({
          fetchCell: async () =>
            new Response(null, {
              status,
              headers: { ...mark, "tus-resumable": "1.0.0" },
            }),
        })
      );
      const name = `${status} ${JSON.stringify(mark)}`;
      assert.equal(response.status, status, name);
      assert.equal(response.headers.get("tus-resumable"), "1.0.0", name);
      // The gateway's own header, under both spellings; the cell's mark stays behind.
      assert.deepEqual(
        refusalHeadersOf(response),
        { "exomem-upload-refusal": gone.code, "evermatter-upload-refusal": gone.code },
        name
      );
    }
  });

  it("gives no terminal code to a session answer the cell did not mark as its own gone answer", async () => {
    const gone = CONTRACT.session_gone;
    const cases: Array<[string, number, Record<string, string>, number]> = [
      // A cell whose session routes are off answers its framework's bare 404.
      ["a bare 404", 404, {}, 404],
      // Only the gateway writes its refusal header; a cell's copy of it is no mark.
      ["a 404 carrying the gateway's header", 404, { [gone.header]: gone.code }, 404],
      ["a retryable 503", 503, {}, 503],
      ["a 503 with the mark", 503, { [gone.cell_header]: gone.code }, 503],
      ["a 404 with another mark", 404, { [gone.cell_header]: "SOMETHING_ELSE" }, 404],
      [
        "a 404 whose two spellings disagree",
        404,
        {
          [gone.cell_header]: gone.code,
          [`evermatter-${gone.cell_header.slice("exomem-".length)}`]: "SOMETHING_ELSE",
        },
        502,
      ],
    ];
    for (const [name, status, mark, expected] of cases) {
      const { request } = sessionRequest(await compositeSecret(), { method: "HEAD" });
      const response = await handleCloudUploadSessionRequest(
        request,
        deps({
          fetchCell: async () => new Response(null, { status, headers: mark }),
        })
      );
      assert.equal(response.status, expected, name);
      assert.deepEqual(refusalHeadersOf(response), {}, name);
    }
  });

  it("never relays either refusal header from a cell on any upload route", async () => {
    const answered = (
      status: number,
      body: BodyInit | null,
      headers: Record<string, string> = {}
    ) =>
      deps({
        fetchCell: async (_input, init) => {
          if (init?.body) await new Response(init.body as ReadableStream).arrayBuffer();
          return new Response(body, { status, headers: { ...CELL_REFUSAL_HEADERS, ...headers } });
        },
      });
    const created = {
      location: `/upload/sessions/${SESSION_ID}`,
      "exomem-upload-secret": CELL_SECRET,
    };
    const cases: Array<[string, () => Promise<Response>, number]> = [
      [
        "/upload",
        async () =>
          handleCloudUploadRequest(
            uploadRequest(await handoffToken(SAVE_BOUND_TICKET_PREFIX)),
            answered(201, '{"outcome":"saved"}', { "content-type": "application/json" })
          ),
        201,
      ],
      [
        "a session create",
        async () =>
          handleCloudUploadSessionCreateRequest(
            createRequest(await handoffToken()),
            answered(201, null, created)
          ),
        201,
      ],
      [
        "a refused session create",
        async () =>
          handleCloudUploadSessionCreateRequest(
            createRequest(await handoffToken()),
            answered(404, '{"code":"UPLOAD_SESSION_NOT_FOUND"}', {
              "content-type": "application/json",
            })
          ),
        404,
      ],
      [
        "the sender",
        async () =>
          handleCloudUploadSessionSenderRequest(
            senderRequest(await handoffToken(SAVE_BOUND_TICKET_PREFIX)),
            answered(200, "#evermatter\n", { "content-type": "text/plain" })
          ),
        200,
      ],
      [
        "a session part",
        async () =>
          handleCloudUploadSessionRequest(
            sessionRequest(await compositeSecret(), {
              method: "PATCH",
              headers: { "content-type": "application/offset+octet-stream", "upload-offset": "0" },
            }).request,
            answered(204, null, { "upload-offset": "10" })
          ),
        204,
      ],
    ];
    for (const [name, call, status] of cases) {
      const response = await call();
      assert.equal(response.status, status, name);
      assert.deepEqual(refusalHeadersOf(response), {}, name);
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

  it("keeps serving when a client leaves a part during its login lookup", async (t) => {
    const listen = async (server: Server) => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
      return (server.address() as AddressInfo).port;
    };
    const cellPort = await listen(createServer((_request, response) => void response.end()));
    const looking = Promise.withResolvers<AbortSignal>();
    const lookup = Promise.withResolvers<ActiveCloudOAuthLogin>();
    const answered = Promise.withResolvers<void>();
    const previous = process.env.EXOMEM_CLOUD_MCP_PATH;
    process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp";
    const gateway = createGatewayServer({
      handleCloudUploadSession: async (request) => {
        const answer = await handleCloudUploadSessionRequest(
          request,
          deps({
            findLogin: () => {
              looking.resolve(request.signal);
              return lookup.promise;
            },
            fetchCell: ((_input: unknown, init: Parameters<typeof undiciFetch>[1]) =>
              undiciFetch(`http://127.0.0.1:${cellPort}/`, init)) as unknown as typeof fetch,
          })
        );
        answered.resolve();
        return answer;
      },
    });
    if (previous === undefined) delete process.env.EXOMEM_CLOUD_MCP_PATH;
    else process.env.EXOMEM_CLOUD_MCP_PATH = previous;
    const socket = connect(await listen(gateway), "127.0.0.1");
    await once(socket, "connect");
    socket.write(
      [
        `PATCH /upload/sessions/${SESSION_ID} HTTP/1.1`,
        "Host: gateway",
        `Exomem-Upload-Secret: ${await compositeSecret()}`,
        "Content-Type: application/offset+octet-stream",
        "Upload-Offset: 0",
        "Tus-Resumable: 1.0.0",
        "Content-Length: 1000",
        "",
        "first bytes",
      ].join("\r\n")
    );
    const signal = await looking.promise;
    socket.destroy();
    if (!signal.aborted) await once(signal, "abort");
    lookup.resolve(LOGIN);
    await answered.promise;
    // An unhandled rejection ends the gateway process. Here it fails this test.
    await new Promise((resolve) => setImmediate(resolve));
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

  it("binds a proof's payload keys to the contract's fields for the session purpose", async () => {
    let seen: string[] = [];
    const { request } = sessionRequest(await compositeSecret(), { method: "HEAD" });
    await handleCloudUploadSessionRequest(
      request,
      deps({
        fetchCell: async (_input, init) => {
          const headers = new Headers(init?.headers);
          const proof = await jwtVerify(headers.get("x-exomem-cloud-origin")!, publicKey, {
            issuer: RESOURCE,
            audience: "exomem-cloud-origin",
          });
          seen = Object.keys(proof.payload);
          return new Response(null, { status: 204 });
        },
      })
    );
    assert.deepEqual(
      seen.sort(),
      [
        ...CONTRACT.proofs.common_fields,
        ...CONTRACT.proofs.purposes["upload-session"].fields,
      ].sort()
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
    const busy = await handleCloudUploadSessionRequest(second, sessionDeps);
    assert.equal(busy.status, 429);
    assert.ok(Number(busy.headers.get("retry-after")) > 0, "a busy answer says when to retry");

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

  it("ends a part whose body stalls, so its slot serves the next request", async () => {
    const sessionDeps = deps({
      maxUploadSessions: 1,
      uploadPartIdleMs: 20,
      fetchCell: async (_input, init) => {
        // The cell reads the part to its end, as a real cell does; a stalled body never ends.
        if (init?.body) await new Response(init.body as ReadableStream).arrayBuffer();
        return new Response(null, { status: 204, headers: { "upload-offset": "10" } });
      },
    });
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("first bytes"));
      },
    });
    const { request: part } = sessionRequest(await compositeSecret(), {
      method: "PATCH",
      headers: { "content-type": "application/offset+octet-stream", "upload-offset": "0" },
      body: stalled,
    });
    const ended = await handleCloudUploadSessionRequest(part, sessionDeps);
    // The caller stalled, not the cell: the answer says so, and the part resumes from HEAD.
    assert.equal(ended.status, 408);
    assert.equal(((await ended.clone().json()) as { error: string }).error, "UPLOAD_PART_IDLE");
    // The slot frees when the answer's body ends, as a served answer's does.
    await ended.text();

    const { request: next } = sessionRequest(await compositeSecret(), { method: "HEAD" });
    assert.equal((await handleCloudUploadSessionRequest(next, sessionDeps)).status, 204);
  });

  it("counts session slots per tenant, so a tenant's other clients cannot take more", async () => {
    let releaseCell!: (response: Response) => void;
    const cellGate = new Promise<Response>((resolve) => {
      releaseCell = resolve;
    });
    const otherClient = { ...LOGIN, clientId: "https://other.example.test/oauth/metadata.json" };
    let calls = 0;
    const sessionDeps = deps({
      // Four requests from one client, then one from another client of the same tenant.
      findLogin: async () => (calls++ < 4 ? LOGIN : otherClient),
      fetchCell: async () => cellGate,
    });
    const held = [];
    for (let i = 0; i < 4; i += 1) {
      const { request } = sessionRequest(await compositeSecret(), { method: "HEAD" });
      held.push(handleCloudUploadSessionRequest(request, sessionDeps));
    }
    await new Promise((resolve) => setImmediate(resolve));
    const { request: other } = sessionRequest(await compositeSecret(otherClient), {
      method: "HEAD",
    });
    assert.equal((await handleCloudUploadSessionRequest(other, sessionDeps)).status, 429);
    releaseCell(new Response(null, { status: 200 }));
    await Promise.all(held);
  });

  it("answers every session write on a re-keying cell with its retry time, as /upload does", async () => {
    const retryAt = new Date("2030-01-01T00:00:00Z");
    const rekeying = deps({
      findLogin: async () => ({
        ...LOGIN,
        cellDesiredState: "read_only",
        rekeyNewCellId: OTHER_CELL,
        rekeyRetryAt: retryAt,
      }),
    });
    const previous = process.env.EXOMEM_TENANT_LOCK;
    process.env.EXOMEM_TENANT_LOCK = "true";
    try {
      const answers = [
        await handleCloudUploadSessionCreateRequest(createRequest(await handoffToken()), rekeying),
        await handleCloudUploadSessionRequest(
          sessionRequest(await compositeSecret(), {
            method: "PATCH",
            headers: { "content-type": "application/offset+octet-stream" },
          }).request,
          rekeying
        ),
        await handleCloudUploadSessionRequest(
          sessionRequest(await compositeSecret(), { method: "HEAD" }).request,
          rekeying
        ),
      ];
      for (const answer of answers) {
        assert.equal(answer.status, 503);
        const body = (await answer.json()) as { error: string; retry_at: string };
        assert.equal(body.error, "CELL_REKEYING");
        assert.equal(body.retry_at, retryAt.toISOString());
      }
    } finally {
      if (previous === undefined) delete process.env.EXOMEM_TENANT_LOCK;
      else process.env.EXOMEM_TENANT_LOCK = previous;
    }
  });

  it("reads the session secret under either spelling and relays the cell's under both", async () => {
    const created = await handleCloudUploadSessionCreateRequest(
      createRequest(await handoffToken()),
      deps({
        fetchCell: async () =>
          new Response(null, {
            status: 201,
            headers: {
              location: `/upload/sessions/${SESSION_ID}`,
              "evermatter-upload-secret": CELL_SECRET,
            },
          }),
      })
    );
    assert.equal(created.status, 201);
    const secret = created.headers.get("evermatter-upload-secret")!;
    assert.equal(created.headers.get("exomem-upload-secret"), secret);
    assert.ok(secret.endsWith(`:${CELL_SECRET}`));

    // A caller after the rename sends only the new spelling, and its part reaches the cell.
    let cellSecret: string | null = null;
    const { request } = sessionRequest("", { headers: { "evermatter-upload-secret": secret } });
    request.headers.delete("exomem-upload-secret");
    const head = await handleCloudUploadSessionRequest(
      request,
      deps({
        fetchCell: async (_input, init) => {
          cellSecret = new Headers(init?.headers).get("evermatter-upload-secret");
          return new Response(null, { status: 200, headers: { "upload-offset": "0" } });
        },
      })
    );
    assert.equal(head.status, 200);
    assert.equal(cellSecret, CELL_SECRET);

    // Two spellings that disagree are refused like any malformed secret, before the cell.
    const { request: conflicting } = sessionRequest(secret, {
      headers: { "evermatter-upload-secret": await compositeSecret(LOGIN, OTHER_SESSION_ID) },
    });
    assert.equal((await handleCloudUploadSessionRequest(conflicting, deps())).status, 401);
  });

  it("keeps every wire constant the gateway uses equal to the contract", () => {
    const envelopes = Object.values(CLOUD_UPLOAD_ENVELOPES);
    assert.equal(envelopes.length, CONTRACT.envelopes.length);
    assert.deepEqual(
      new Map(envelopes.map(({ envelope, ticket }) => [envelope, ticket])),
      new Map(
        CONTRACT.envelopes.map(({ envelope_prefix, ticket_prefix }) => [
          envelope_prefix,
          ticket_prefix,
        ])
      )
    );
    assert.equal(CLOUD_SESSION_ID_PATTERN.source, CONTRACT.session_id_pattern);
    assert.equal(CLOUD_UPLOAD_SESSIONS_PATH, CONTRACT.paths.create);
    assert.equal(`${CLOUD_UPLOAD_SESSIONS_PATH}/{id}`, CONTRACT.paths.session);
    assert.equal(CLOUD_UPLOAD_SESSION_SENDER_PATH, CONTRACT.paths.sender);
    assert.deepEqual(CLOUD_UPLOAD_SESSION_METHODS, CONTRACT.methods.session);
    assert.deepEqual(CLOUD_UPLOAD_SESSION_SENDER_METHODS, CONTRACT.methods.sender);
    assert.equal(CLOUD_UPLOAD_PATCH_MAX_BYTES, CONTRACT.limits.patch_declared_body_max_bytes);
    assert.equal(CLOUD_UPLOAD_CELL_ANSWER_MAX_BYTES, CONTRACT.limits.cell_answer_max_bytes);
    assert.deepEqual(
      CLOUD_UPLOAD_TUS_RELAYED_HEADERS,
      CONTRACT.headers.tus_relayed.map((name) => name.toLowerCase())
    );
    assert.equal(
      CLOUD_UPLOAD_SESSION_SECRET_HEADER.legacy,
      CONTRACT.headers.session_secret.toLowerCase()
    );
    assert.equal(
      CLOUD_UPLOAD_SESSION_REFUSAL_HEADER.legacy,
      CONTRACT.session_authority_ended.header.toLowerCase()
    );
    assert.equal(CLOUD_UPLOAD_SESSION_AUTHORITY_ENDED, CONTRACT.session_authority_ended.code);
    assert.equal(
      CLOUD_UPLOAD_SESSION_REFUSAL_HEADER.legacy,
      CONTRACT.session_gone.header.toLowerCase()
    );
    assert.equal(CLOUD_UPLOAD_SESSION_GONE, CONTRACT.session_gone.code);
    assert.deepEqual(CLOUD_UPLOAD_SESSION_GONE_STATUSES, CONTRACT.session_gone.status);
    assert.equal(
      CLOUD_UPLOAD_CELL_REFUSAL_HEADER.legacy,
      CONTRACT.headers.cell_refusal.toLowerCase()
    );
    assert.equal(
      CLOUD_UPLOAD_CELL_REFUSAL_HEADER.legacy,
      CONTRACT.session_gone.cell_header.toLowerCase()
    );
    assert.equal(CLOUD_UPLOAD_STATE_HEADER.legacy, CONTRACT.relay.state_header.toLowerCase());
  });

  it("admits each envelope kind on exactly the routes the contract lists for it", async () => {
    const routes: Record<
      string,
      (token: string, d: CloudGatewayDependencies) => Promise<Response>
    > = {
      [CLOUD_UPLOAD_PATH]: (token, d) => handleCloudUploadRequest(uploadRequest(token), d),
      [CLOUD_UPLOAD_SESSIONS_PATH]: (token, d) =>
        handleCloudUploadSessionCreateRequest(createRequest(token), d),
      [CLOUD_UPLOAD_SESSION_SENDER_PATH]: (token, d) =>
        handleCloudUploadSessionSenderRequest(senderRequest(token), d),
    };
    assert.deepEqual(
      [...new Set(CONTRACT.envelopes.flatMap((envelope) => envelope.routes))].sort(),
      Object.keys(routes).sort(),
      "the contract names an envelope route the gateway does not serve"
    );
    for (const envelope of CONTRACT.envelopes) {
      for (const [path, call] of Object.entries(routes)) {
        let reached = false;
        const response = await call(
          await handoffToken(envelope.ticket_prefix),
          deps({
            fetchCell: async () => {
              reached = true;
              return new Response(null, { status: 503 });
            },
          })
        );
        const name = `${envelope.envelope_prefix} on ${path}`;
        assert.equal(reached, envelope.routes.includes(path), name);
        if (!reached) assert.equal(response.status, 401, name);
      }
    }
  });

  it("does not exist while the switch is off", async () => {
    const off = deps({ config: { ...CONFIG, uploadSessionsEnabled: false } });
    const cases: Array<Promise<Response>> = [
      handleCloudUploadSessionCreateRequest(createRequest(await handoffToken()), off),
      handleCloudUploadSessionSenderRequest(
        senderRequest(await handoffToken(SAVE_BOUND_TICKET_PREFIX)),
        off
      ),
      handleCloudUploadSessionRequest(
        sessionRequest(await compositeSecret(), { method: "PATCH" }).request,
        off
      ),
    ];
    for (const pending of cases) {
      assert.equal((await pending).status, 404);
    }
  });
});
