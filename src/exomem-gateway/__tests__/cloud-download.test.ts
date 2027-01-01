import assert from "node:assert/strict";
import {
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
} from "node:crypto";
import { once } from "node:events";
import { connect } from "node:net";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { inspect } from "node:util";
import { jwtVerify } from "jose";
import { deriveCloudCellBearer } from "../../lib/exomem-hosted/cloud-cell-bearer";
import type { ExomemCloudConfig } from "../../lib/exomem-hosted/cloud-config";
import type {
  ActiveCloudOAuthAccessToken,
  ActiveCloudOAuthLogin,
} from "../../lib/exomem-hosted/cloud-oauth";
import { EXOMEM_RATE_LIMITS } from "../../lib/exomem-hosted/rate-limit";
import {
  downloadTicketLifetimeSeconds,
  signDownloadTicket,
} from "../../lib/exomem-hosted/cloud-download-ticket";
import {
  cloudMediaDownloadLimit,
  handleCloudDownloadRequest,
  handleCloudMcpRequest,
  handleCloudUploadRequest,
  resetCloudGatewayConcurrencyForTests,
  type CloudGatewayDependencies,
} from "../cloud-handler";
import { createGatewayServer } from "../server";
import {
  DOWNLOAD_TICKET_CONTRACT,
  EXAMPLE_CONFIG,
  EXAMPLE_EXPIRES_AT,
  EXAMPLE_LOGIN,
  EXAMPLE_SIGNING_KEY,
} from "./download-ticket-fixture";
import { testUpstream } from "./upstream-fixture";

// add-cloud-media-store: the gateway half of the exact-original download.
// The cell half is proved in the Exomem repository.

const CELL = "aaaaaaaaaaaaaaaa";
const RESOURCE = "https://cloud.example.test/mcp/v1";
const CELL_TOKEN_KEY = Buffer.alloc(32, 7);
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const CONFIG: ExomemCloudConfig = {
  mcpUrl: RESOURCE,
  acceptedResources: [RESOURCE],
  mcpPath: "/api/exomem/cloud/mcp/v1",
  cellTokenKey: CELL_TOKEN_KEY,
  artifactSigningKey: privateKey,
  uploadCells: new Set([CELL]),
};
const ACCESS: ActiveCloudOAuthAccessToken = {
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
  scopes: ["exomem.read", "exomem.write"],
};
const PATH = "Knowledge Base/Sources/café report.pdf";

function downloadRequest(
  headers: Record<string, string> = { authorization: `Bearer ${"a".repeat(43)}` },
  path = PATH
): Request {
  return new Request(`http://gateway.invalid/download?path=${encodeURIComponent(path)}`, {
    headers,
  });
}

function deps(overrides: Partial<CloudGatewayDependencies> = {}): CloudGatewayDependencies {
  return {
    upstream: testUpstream(),
    config: CONFIG,
    findAccessToken: async () => ACCESS,
    findLogin: async () => ACCESS,
    takeRateLimit: async () => true,
    fetchCell: async () => assert.fail("the cell was contacted"),
    ...overrides,
  };
}

describe("Cloud exact-original download at the gateway", () => {
  beforeEach(() => resetCloudGatewayConcurrencyForTests());

  it("answers 401 without contacting the cell when the token is missing, unknown, revoked or expired", async () => {
    // The token lookup returns null for an unknown, revoked or expired token alike.
    const cases: Array<[string, Record<string, string>]> = [
      ["no token", {}],
      ["a malformed header", { authorization: "Basic abc" }],
      ["a bad, revoked or expired token", { authorization: `Bearer ${"b".repeat(43)}` }],
    ];
    for (const [name, headers] of cases) {
      const response = await handleCloudDownloadRequest(
        downloadRequest(headers),
        deps({ findAccessToken: async () => null })
      );
      assert.equal(response.status, 401, name);
      assert.match(response.headers.get("www-authenticate") ?? "", /^Bearer /, name);
    }
  });

  it("refuses an `exs_` bearer outright — the download route is OAuth-only (review B4)", async () => {
    // Before the shared admission helper, this route never learned the prefix
    // dispatch: an OAuth token whose bytes collided with `exs_` — or a service
    // secret — could reach a cell here. Neither lookup may even be asked now.
    const response = await handleCloudDownloadRequest(
      downloadRequest({ authorization: `Bearer exs_${"b".repeat(43)}` }),
      deps({
        findAccessToken: async () => assert.fail("the OAuth lookup never sees an `exs_` bearer"),
        findServiceCredential: async () =>
          assert.fail("the download route never resolves a service credential"),
      })
    );
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "ACCESS_TOKEN_INVALID" });
  });

  it("answers 401 without contacting the cell when the login was revoked since the token was issued", async () => {
    const response = await handleCloudDownloadRequest(
      downloadRequest(),
      deps({ findLogin: async () => null })
    );
    assert.equal(response.status, 401);
  });

  it("forwards with a fresh download proof bound to the path and no caller credential", async () => {
    let url = "";
    let headers = new Headers();
    const response = await handleCloudDownloadRequest(
      downloadRequest({ authorization: `Bearer ${"a".repeat(43)}`, cookie: "session=1" }),
      deps({
        fetchCell: async (input, init) => {
          url = String(input);
          headers = new Headers(init?.headers);
          return new Response("original", { status: 200 });
        },
      })
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "original");
    assert.equal(
      url.startsWith(`http://cell.exo-cell-${CELL}.svc.cluster.local:8765/download?`),
      true
    );
    assert.equal(new URL(url).searchParams.get("path"), PATH);
    assert.equal(
      headers.get("authorization"),
      `Bearer ${deriveCloudCellBearer(CELL_TOKEN_KEY, CELL)}`
    );
    assert.equal(headers.get("cookie"), null);
    const proof = await jwtVerify(headers.get("x-exomem-cloud-origin")!, publicKey, {
      issuer: RESOURCE,
      audience: "exomem-cloud-origin",
    });
    assert.equal(proof.payload.purpose, "download");
    assert.equal(
      proof.payload.target_sha256,
      createHash("sha256").update(PATH, "utf8").digest("hex")
    );
    assert.equal(proof.payload.cell_id, CELL);
    assert.ok(proof.payload.exp! - proof.payload.iat! <= 60);
  });

  // A cell that cellctl placed under the new name is reached there, not under the original name.
  it("forwards to the namespace cellctl stored for the cell", async () => {
    let url = "";
    const response = await handleCloudDownloadRequest(
      downloadRequest({ authorization: `Bearer ${"a".repeat(43)}` }),
      deps({
        findLogin: async () => ({ ...ACCESS, cellNamespace: `evm-cell-${CELL}` }),
        fetchCell: async (input) => {
          url = String(input);
          return new Response("original", { status: 200 });
        },
      })
    );
    assert.equal(response.status, 200);
    assert.equal(
      url.startsWith(`http://cell.evm-cell-${CELL}.svc.cluster.local:8765/download?`),
      true
    );
  });

  // The stored name is data: a value that is not this cell's own must never become a hostname, and
  // the original name is no fallback because it would hide the corrupt value.
  it("refuses a stored namespace that is not the cell's own without contacting a cell", async () => {
    const response = await handleCloudDownloadRequest(
      downloadRequest({ authorization: `Bearer ${"a".repeat(43)}` }),
      deps({ findLogin: async () => ({ ...ACCESS, cellNamespace: "evm-cell-bbbbbbbbbbbbbbbb" }) })
    );
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "CELL_NAMESPACE_INVALID" });
  });

  it("passes Range through and relays the 206 with its headers, dropping the cell's others", async () => {
    let range: string | null = null;
    const response = await handleCloudDownloadRequest(
      downloadRequest({ authorization: `Bearer ${"a".repeat(43)}`, range: "bytes=2-5" }),
      deps({
        fetchCell: async (_input, init) => {
          range = new Headers(init?.headers).get("range");
          return new Response("cdef", {
            status: 206,
            headers: {
              "content-length": "4",
              "content-range": "bytes 2-5/10",
              "accept-ranges": "bytes",
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="report.pdf"',
              "x-exomem-sha256": "ab".repeat(32),
              "x-exomem-size": "10",
              "cache-control": "public, max-age=999",
              "set-cookie": "cell=1",
            },
          });
        },
      })
    );
    assert.equal(range, "bytes=2-5");
    assert.equal(response.status, 206);
    assert.equal(await response.text(), "cdef");
    assert.equal(response.headers.get("content-range"), "bytes 2-5/10");
    assert.equal(response.headers.get("accept-ranges"), "bytes");
    assert.equal(response.headers.get("content-type"), "application/pdf");
    assert.equal(response.headers.get("content-disposition"), 'attachment; filename="report.pdf"');
    assert.equal(response.headers.get("x-exomem-sha256"), "ab".repeat(32));
    assert.equal(response.headers.get("x-exomem-size"), "10");
    // Old-release clients read only `x-exomem-*`, so each media header goes out under both spellings.
    assert.equal(response.headers.get("x-evermatter-sha256"), "ab".repeat(32));
    assert.equal(response.headers.get("x-evermatter-size"), "10");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
  });

  it("relays a media header sent under either spelling under both", async () => {
    for (const [name, value] of [
      ["x-exomem-sha256", "ab".repeat(32)],
      ["x-evermatter-sha256", "cd".repeat(32)],
    ]) {
      const response = await handleCloudDownloadRequest(
        downloadRequest(),
        deps({
          fetchCell: async () => new Response("bytes", { status: 200, headers: { [name]: value } }),
        })
      );
      assert.equal(response.status, 200, `${name} in`);
      assert.equal(await response.text(), "bytes");
      assert.equal(response.headers.get("x-exomem-sha256"), value, `${name} in`);
      assert.equal(response.headers.get("x-evermatter-sha256"), value, `${name} in`);
    }
  });

  it("refuses a cell answer whose two spellings of one header disagree", async () => {
    const response = await handleCloudDownloadRequest(
      downloadRequest(),
      deps({
        fetchCell: async () =>
          new Response("bytes", {
            status: 200,
            headers: {
              "x-exomem-sha256": "ab".repeat(32),
              "x-evermatter-sha256": "cd".repeat(32),
            },
          }),
      })
    );
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "CELL_ANSWER_INVALID" });
  });

  it("does not follow a redirect from the cell", async () => {
    let calls = 0;
    let redirect: RequestRedirect | undefined;
    const response = await handleCloudDownloadRequest(
      downloadRequest(),
      deps({
        fetchCell: async (_input, init) => {
          calls += 1;
          redirect = init?.redirect;
          return new Response(null, { status: 302, headers: { location: "https://evil.test/x" } });
        },
      })
    );
    assert.equal(calls, 1);
    assert.equal(redirect, "manual");
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("location"), null);
  });

  it("reports the cell's bearer or proof refusal as a gateway fault, not as the caller's token", async () => {
    const response = await handleCloudDownloadRequest(
      downloadRequest(),
      deps({
        fetchCell: async () => Response.json({ code: "DOWNLOAD_UNAVAILABLE" }, { status: 401 }),
      })
    );
    assert.equal(response.status, 502);
  });

  it("does not exist until a cell is selected, and refuses a cell that is not", async () => {
    const unselected = await handleCloudDownloadRequest(
      downloadRequest(),
      deps({ config: { ...CONFIG, uploadCells: undefined } })
    );
    assert.equal(unselected.status, 404);
    const other = await handleCloudDownloadRequest(
      downloadRequest(),
      deps({ config: { ...CONFIG, uploadCells: new Set(["bbbbbbbbbbbbbbbb"]) } })
    );
    assert.equal(other.status, 404);
  });

  it("destroys a download whose reader stops reading and returns its slots", async () => {
    const previousPath = process.env.EXOMEM_CLOUD_MCP_PATH;
    process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp";
    const server = createGatewayServer({
      downloadIdleMs: 150,
      handleCloudDownload: (request) =>
        handleCloudDownloadRequest(
          request,
          deps({
            // An endless original: only backpressure from the client stops it.
            fetchCell: async () =>
              new Response(
                new ReadableStream({
                  pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024)),
                })
              ),
          })
        ),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const open = async () => {
      const socket = connect(address.port, "127.0.0.1");
      await once(socket, "connect");
      socket.write(
        `GET /download?path=${encodeURIComponent(PATH)} HTTP/1.1\r\nhost: gateway.invalid\r\nauthorization: Bearer ${"a".repeat(43)}\r\n\r\n`
      );
      // The reader never reads past the first chunk, so the stream stalls on backpressure.
      socket.pause();
      return socket;
    };
    const readStatusLine = async (socket: ReturnType<typeof connect>) =>
      await new Promise<string>((resolve, reject) => {
        let response = "";
        const onData = (chunk: Buffer) => {
          response += chunk.toString();
          if (!response.includes("\r\n")) return;
          clearTimeout(timer);
          socket.off("data", onData);
          resolve(response);
        };
        const timer = setTimeout(() => {
          socket.off("data", onData);
          reject(new Error("timed out waiting for the response status line"));
        }, 1000);
        socket.on("data", onData);
      });
    const sockets = [];
    try {
      for (let index = 0; index < 4; index += 1) sockets.push(await open());
      await new Promise((resolve) => setTimeout(resolve, 50));
      const refused = await open();
      sockets.push(refused);
      const refusalResponse = readStatusLine(refused);
      refused.resume();
      assert.match(
        await refusalResponse,
        /^HTTP\/1\.1 429/,
        "the stalled readers hold every per-owner slot"
      );

      // A paused socket never sees the close, so wait out the idle bound instead.
      await new Promise((resolve) => setTimeout(resolve, 400));
      const admitted = await open();
      sockets.push(admitted);
      const answerResponse = readStatusLine(admitted);
      admitted.resume();
      assert.match(
        await answerResponse,
        /^HTTP\/1\.1 200/,
        "the destroyed readers returned their slots"
      );
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
      server.closeAllConnections();
      if (previousPath === undefined) delete process.env.EXOMEM_CLOUD_MCP_PATH;
      else process.env.EXOMEM_CLOUD_MCP_PATH = previousPath;
    }
  });
});

// add-cloud-media-access: the same route for a signed-in browser. The app mints the ticket;
// the gateway holds the other half of the shared key and the per-request authority.
describe("Cloud download ticket at the gateway", () => {
  beforeEach(() => resetCloudGatewayConcurrencyForTests());

  const MAC_KEY = Buffer.alloc(32, 11);
  // The owner's Home login: first-party, with the tenant and cell the ticket names.
  const HOME_LOGIN: ActiveCloudOAuthAccessToken = {
    ...ACCESS,
    clientId: "exomem-home",
    firstParty: true,
    client: { ...ACCESS.client, admissionMode: "first_party" },
  };
  const CLAIMS = {
    tenantId: HOME_LOGIN.tenantId,
    cellId: CELL,
    familyId: HOME_LOGIN.familyId,
    grantId: HOME_LOGIN.grantId,
  };

  function ticket(options: Parameters<typeof signDownloadTicket>[2] = {}, path = PATH): string {
    return signDownloadTicket({ ...CLAIMS, path }, MAC_KEY, options);
  }

  function ticketRequest(
    token: string,
    options: { path?: string; headers?: Record<string, string> } = {}
  ): Request {
    const query = new URLSearchParams({ path: options.path ?? PATH, ticket: token });
    return new Request(`http://gateway.invalid/download?${query}`, { headers: options.headers });
  }

  function ticketDeps(overrides: Partial<CloudGatewayDependencies> = {}) {
    return deps({
      controlPlaneKey: MAC_KEY,
      findAccessToken: async () => assert.fail("a ticket never reaches the bearer lookup"),
      findLogin: async () => HOME_LOGIN,
      ...overrides,
    });
  }

  it("serves a 206 for a Range request and the same ticket again for the next seek", async () => {
    const token = ticket();
    const ranges: Array<string | null> = [];
    let proofHeader: string | null = null;
    let url = "";
    const fetchCell = async (input: string | URL | Request, init?: RequestInit) => {
      url = String(input);
      const headers = new Headers(init?.headers);
      ranges.push(headers.get("range"));
      proofHeader = headers.get("x-exomem-cloud-origin");
      assert.equal(
        headers.get("authorization"),
        `Bearer ${deriveCloudCellBearer(CELL_TOKEN_KEY, CELL)}`
      );
      return new Response("cdef", {
        status: 206,
        headers: { "content-range": "bytes 2-5/10", "content-type": "video/mp4" },
      });
    };
    for (const range of ["bytes=2-5", "bytes=6-9"]) {
      const response = await handleCloudDownloadRequest(
        ticketRequest(token, { headers: { range } }),
        ticketDeps({ fetchCell })
      );
      assert.equal(response.status, 206);
      assert.equal(response.headers.get("content-range"), "bytes 2-5/10");
      assert.equal(response.headers.get("content-type"), "video/mp4");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      assert.equal(response.headers.get("content-security-policy"), "sandbox");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(await response.text(), "cdef");
    }
    assert.deepEqual(ranges, ["bytes=2-5", "bytes=6-9"]);
    assert.equal(new URL(url).searchParams.get("ticket"), null, "the ticket stays at the gateway");
    const proof = await jwtVerify(proofHeader!, publicKey, {
      issuer: RESOURCE,
      audience: "exomem-cloud-origin",
    });
    assert.equal(proof.payload.purpose, "download");
    assert.equal(
      proof.payload.target_sha256,
      createHash("sha256").update(PATH, "utf8").digest("hex")
    );
  });

  it("looks the login up by the ticket's own path digest and expiry, so a ticket without its stored row finds none", async () => {
    const now = Math.floor(Date.now() / 1000);
    let selector: unknown;
    const response = await handleCloudDownloadRequest(
      ticketRequest(ticket({ now })),
      ticketDeps({
        findLogin: async (looked) => {
          selector = looked;
          return null;
        },
      })
    );
    assert.equal(response.status, 401);
    assert.deepEqual(selector, {
      familyId: CLAIMS.familyId,
      grantId: CLAIMS.grantId,
      ticket: {
        pathSha256: createHash("sha256").update(PATH, "utf8").digest("hex"),
        expiresAt: now + downloadTicketLifetimeSeconds(),
      },
    });
  });

  it("refuses a ticket that is expired, for another path, forged or the wrong shape before any lookup or cell contact", async () => {
    const issuedLongAgo = Math.floor(Date.now() / 1000) - downloadTicketLifetimeSeconds() - 5;
    // The last character can hold unused bits, so change one inside the signature.
    const valid = ticket();
    const tampered = `${valid.slice(0, -5)}${valid.at(-5) === "A" ? "B" : "A"}${valid.slice(-4)}`;
    const cases: Array<[string, Request]> = [
      ["expired", ticketRequest(ticket({ now: issuedLongAgo }))],
      ["another path", ticketRequest(ticket({}, "Recordings/other.mp4"))],
      [
        "wrong key",
        ticketRequest(signDownloadTicket({ ...CLAIMS, path: PATH }, Buffer.alloc(32, 12))),
      ],
      ["tampered", ticketRequest(tampered)],
      ["not a ticket", ticketRequest("x")],
    ];
    for (const [name, request] of cases) {
      const response = await handleCloudDownloadRequest(
        request,
        ticketDeps({
          findLogin: async () => assert.fail(`${name}: the login was looked up`),
        })
      );
      assert.equal(response.status, 401, name);
      assert.deepEqual(await response.json(), { error: "DOWNLOAD_TICKET_INVALID" }, name);
      assert.equal(response.headers.get("content-security-policy"), "sandbox", name);
    }
  });

  it("needs exactly one ticket, one path and no bearer beside it", async () => {
    const token = ticket();
    const twoTickets = new Request(
      `http://gateway.invalid/download?${new URLSearchParams([
        ["path", PATH],
        ["ticket", token],
        ["ticket", token],
      ])}`
    );
    const noPath = new Request(`http://gateway.invalid/download?ticket=${token}`);
    assert.equal((await handleCloudDownloadRequest(twoTickets, ticketDeps())).status, 400);
    assert.equal((await handleCloudDownloadRequest(noPath, ticketDeps())).status, 400);
    const withBearer = await handleCloudDownloadRequest(
      ticketRequest(token, { headers: { authorization: `Bearer ${"a".repeat(43)}` } }),
      ticketDeps()
    );
    assert.equal(withBearer.status, 400);
    assert.deepEqual(await withBearer.json(), { error: "AMBIGUOUS_CREDENTIAL" });
  });

  it("stops at the login: revoked, not first-party, or another tenant or cell", async () => {
    const cases: Array<
      [string, Awaited<ReturnType<NonNullable<CloudGatewayDependencies["findLogin"]>>>]
    > = [
      ["revoked, blocked or deleting", null],
      ["a third-party login", { ...HOME_LOGIN, firstParty: false }],
      ["another tenant", { ...HOME_LOGIN, tenantId: "7a1c1b7e-2a4b-4c55-9d8e-0a1b2c3d4e5f" }],
      ["another cell", { ...HOME_LOGIN, cellId: "bbbbbbbbbbbbbbbb" }],
    ];
    for (const [name, login] of cases) {
      const response = await handleCloudDownloadRequest(
        ticketRequest(ticket()),
        ticketDeps({ findLogin: async () => login })
      );
      assert.equal(response.status, 401, name);
    }
  });

  it("refuses a cell that is stopped, held for deletion or not selected, without contacting it", async () => {
    const stopped = await handleCloudDownloadRequest(
      ticketRequest(ticket()),
      ticketDeps({ findLogin: async () => ({ ...HOME_LOGIN, cellDesiredState: "stopped" }) })
    );
    assert.equal(stopped.status, 503);
    const unselected = await handleCloudDownloadRequest(
      ticketRequest(ticket()),
      ticketDeps({ config: { ...CONFIG, uploadCells: new Set(["bbbbbbbbbbbbbbbb"]) } })
    );
    assert.equal(unselected.status, 404);
    const readOnly = await handleCloudDownloadRequest(
      ticketRequest(ticket()),
      ticketDeps({
        findLogin: async () => ({ ...HOME_LOGIN, cellDesiredState: "read_only" }),
        fetchCell: async () => new Response("kept", { status: 200 }),
      })
    );
    assert.equal(readOnly.status, 200, "a read-only account can still play its recordings");
  });

  it("applies the identity rate limit to a ticket and returns the slot when the body ends", async () => {
    const limited = await handleCloudDownloadRequest(
      ticketRequest(ticket()),
      ticketDeps({ takeRateLimit: async () => false })
    );
    assert.equal(limited.status, 429);
    const bodies = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await handleCloudDownloadRequest(
        ticketRequest(ticket()),
        ticketDeps({ fetchCell: async () => new Response("ok", { status: 200 }) })
      );
      assert.equal(response.status, 200, `attempt ${attempt}`);
      bodies.push(await response.text());
    }
    assert.equal(bodies.length, 6, "sequential downloads never exhaust the per-owner slots");
  });

  it("downloads everything a page could run, and plays only audio and video in place", async () => {
    const answer = async (headers: Record<string, string>) => {
      const response = await handleCloudDownloadRequest(
        ticketRequest(ticket()),
        ticketDeps({ fetchCell: async () => new Response("bytes", { status: 200, headers }) })
      );
      assert.equal(response.status, 200);
      await response.text();
      return response.headers.get("content-disposition");
    };
    // The cell's filename survives; only the disposition type is forced.
    assert.equal(
      await answer({
        "content-type": "text/html; charset=utf-8",
        "content-disposition": 'inline; filename="a.html"',
      }),
      'attachment; filename="a.html"'
    );
    assert.equal(await answer({ "content-type": "image/svg+xml" }), "attachment");
    assert.equal(
      await answer({
        "content-type": "application/pdf",
        "content-disposition": 'attachment; filename="r.pdf"',
      }),
      'attachment; filename="r.pdf"'
    );
    assert.equal(await answer({}), "attachment", "a file of no declared type downloads");
    // Audio and video keep the cell's own choice, so a media element can play it.
    assert.equal(await answer({ "content-type": "video/mp4" }), null);
    assert.equal(
      await answer({
        "content-type": "Audio/Mpeg",
        "content-disposition": 'inline; filename="a.mp3"',
      }),
      'inline; filename="a.mp3"'
    );
  });

  it("keeps media streams in a pool of their own, so a full pool never takes MCP's slots", async () => {
    let serverSlotsGivenBack = 0;
    const serverSlot = { release: () => (serverSlotsGivenBack += 1), take: () => true };
    const playing = new TextEncoder().encode("playing");
    // More media slots than the MCP pool has in all: if they shared a pool, MCP would be full.
    const mediaSlots = 20;
    const tenants = Array.from({ length: 6 }, () => randomUUID());
    const stream = (tenantId: string) =>
      handleCloudDownloadRequest(
        ticketRequest(signDownloadTicket({ ...CLAIMS, tenantId, path: PATH }, MAC_KEY)),
        ticketDeps({
          maxMediaDownloads: mediaSlots,
          serverSlot,
          findLogin: async () => ({ ...HOME_LOGIN, tenantId }),
          fetchCell: async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(playing);
                },
              }),
              { status: 200, headers: { "content-type": "video/mp4" } }
            ),
        })
      );

    const open: Response[] = [];
    // Four per tenant is the per-owner rule, and it still holds inside the pool.
    for (const tenantId of tenants.slice(0, 5)) {
      for (let count = 0; count < 4; count += 1) open.push(await stream(tenantId));
    }
    assert.deepEqual(new Set(open.map((response) => response.status)), new Set([200]));
    assert.equal(serverSlotsGivenBack, mediaSlots, "each stream left the server's in-flight count");

    const full = await stream(tenants[5]);
    assert.equal(full.status, 429);
    assert.match(full.headers.get("retry-after") ?? "", /^\d+$/);
    assert.equal(full.headers.get("content-security-policy"), "sandbox");
    assert.equal((await stream(tenants[0])).status, 429, "an owner's fifth stream is refused too");
    assert.equal(serverSlotsGivenBack, mediaSlots, "a refusal never held a slot to give back");

    const mcp = await handleCloudMcpRequest(
      new Request(`http://gateway.invalid${CONFIG.mcpPath}`, {
        method: "POST",
        headers: { authorization: `Bearer ${"a".repeat(43)}`, "content-type": "application/json" },
        body: "{}",
      }),
      deps({
        recordAppUse: async () => undefined,
        serviceNoticeHeader: async () => null,
        fetchCell: async () => new Response("{}", { status: 200 }),
      })
    );
    assert.notEqual(mcp.status, 429, "MCP keeps its slots while every media slot is taken");
    await mcp.text();

    for (const response of open) await response.body?.cancel();
    const after = await stream(tenants[5]);
    assert.equal(after.status, 200, "finished streams give their media slots back");
    await after.body?.cancel();
  });

  it("reads the media pool's size from its setting, and refuses one it cannot use", () => {
    assert.equal(cloudMediaDownloadLimit({}), 16);
    assert.equal(cloudMediaDownloadLimit({ EXOMEM_GATEWAY_MAX_MEDIA_DOWNLOADS: "4" }), 4);
    for (const bad of ["0", "129", "abc", "2.5"]) {
      assert.throws(
        () => cloudMediaDownloadLimit({ EXOMEM_GATEWAY_MAX_MEDIA_DOWNLOADS: bad }),
        /EXOMEM_GATEWAY_MAX_MEDIA_DOWNLOADS/,
        bad
      );
    }
  });

  it("is useless at /mcp and /upload", async () => {
    const token = ticket();
    const calls: string[] = [];
    const guarded = ticketDeps({
      findAccessToken: async () => null,
      fetchCell: async () => {
        calls.push("cell");
        return new Response("no", { status: 200 });
      },
    });
    const mcp = await handleCloudMcpRequest(
      new Request(`http://gateway.invalid/mcp?ticket=${token}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      guarded
    );
    assert.equal(mcp.status, 401);
    const upload = await handleCloudUploadRequest(
      new Request(`http://gateway.invalid/upload?ticket=${token}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: "bytes",
      }),
      guarded
    );
    assert.notEqual(upload.status, 200);
    assert.deepEqual(calls, []);
  });

  it("never writes the ticket to a log", async () => {
    const token = ticket();
    const lines: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const originals = methods.map((name) => console[name]);
    for (const name of methods) {
      console[name] = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    }
    try {
      await handleCloudDownloadRequest(
        ticketRequest(token),
        ticketDeps({ findLogin: async () => null })
      );
      await handleCloudDownloadRequest(
        ticketRequest(token),
        ticketDeps({
          fetchCell: async () => {
            throw new Error(`connect refused for ${token}`);
          },
        })
      );
    } finally {
      methods.forEach((name, index) => (console[name] = originals[index]));
    }
    assert.equal(lines.filter((line) => line.includes(token)).length, 0);
  });
});

// fetch-cloud-originals-with-a-ticket: the same route for an agent's shell. The cell makes the
// ticket from the key header (cloud-handler.test.ts); the contract's example names the login,
// the path and the moment.
describe("Agent download ticket at the gateway", () => {
  const { example, key_label, ticket_prefix, max_ticket_chars } = DOWNLOAD_TICKET_CONTRACT;
  const AGENT_ACCESS: ActiveCloudOAuthAccessToken = {
    ...EXAMPLE_LOGIN,
    scopes: ["exomem.read", "exomem.write"],
  };
  const CONTROL_PLANE_KEY = Buffer.alloc(32, 11);

  beforeEach(() => {
    resetCloudGatewayConcurrencyForTests();
    mock.timers.enable({ apis: ["Date"], now: example.signed_at * 1000 });
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  const macHex = (secret: Buffer, path: string) =>
    createHmac("sha256", secret).update(path, "utf8").digest("hex");

  /** The secret as the contract words it, so these tests never ask the code under test for it. */
  function ticketKey(payload: string, signingKey = EXAMPLE_SIGNING_KEY): Buffer {
    return sign(null, Buffer.from(`${key_label}\0${payload}`, "utf8"), signingKey);
  }

  function agentTicket(
    payload = example.payload,
    path = example.path,
    secret = ticketKey(payload)
  ): string {
    const hex = Buffer.from(payload, "utf8").toString("hex");
    return `${ticket_prefix}${hex}:${macHex(secret, path)}`;
  }

  const fetchAddress = new URL(example.fetch_url);

  function agentRequest(
    ticket = example.fetch_ticket,
    search = fetchAddress.search,
    headers: Record<string, string> = {}
  ): Request {
    return new Request(`http://gateway.invalid${fetchAddress.pathname}${search}`, {
      headers: { authorization: `Bearer ${ticket}`, ...headers },
    });
  }

  function agentDeps(overrides: Partial<CloudGatewayDependencies> = {}) {
    return deps({
      config: EXAMPLE_CONFIG,
      controlPlaneKey: CONTROL_PLANE_KEY,
      findAccessToken: async () => assert.fail("an agent ticket never reaches the bearer lookup"),
      findLogin: async () => EXAMPLE_LOGIN,
      ...overrides,
    });
  }

  /** Dependencies that fail the test on a rate limit, a login lookup or a cell request. */
  function untouched(name: string, overrides: Partial<CloudGatewayDependencies> = {}) {
    return agentDeps({
      takeRateLimit: async () => assert.fail(`${name}: the rate limit was taken`),
      findLogin: async () => assert.fail(`${name}: the login was looked up`),
      ...overrides,
    });
  }

  async function refuses(
    response: Response,
    status: number,
    error: string,
    name: string
  ): Promise<void> {
    assert.equal(response.status, status, name);
    assert.deepEqual(await response.json(), { error }, name);
  }

  it("serves the contract's ticket and path to a third-party login, and serves them again", async () => {
    assert.equal(EXAMPLE_LOGIN.firstParty, false);
    assert.equal(agentTicket(), example.fetch_ticket, "the tests make tickets as the cell does");
    const selectors: unknown[] = [];
    const limits: unknown[] = [];
    const proofs = new Set<string>();
    for (const range of ["bytes=0-3", "bytes=4-7"]) {
      const response = await handleCloudDownloadRequest(
        agentRequest(undefined, undefined, { range }),
        agentDeps({
          findLogin: async (selector, resources) => {
            selectors.push([selector, resources]);
            return EXAMPLE_LOGIN;
          },
          takeRateLimit: async (...limit) => {
            limits.push(limit);
            return true;
          },
          fetchCell: async (input, init) => {
            const url = new URL(String(input));
            assert.deepEqual([...url.searchParams], [["path", example.path]]);
            const headers = new Headers(init?.headers);
            assert.equal(headers.get("range"), range);
            assert.equal(
              headers.get("authorization"),
              `Bearer ${deriveCloudCellBearer(EXAMPLE_CONFIG.cellTokenKey, EXAMPLE_LOGIN.cellId)}`
            );
            for (const [name, value] of headers) {
              assert.equal(value.includes(ticket_prefix), false, `${name} carries the ticket`);
            }
            proofs.add(headers.get("x-evermatter-cloud-origin")!);
            return new Response("menu", {
              status: 206,
              headers: { "content-type": "text/plain", "x-evermatter-sha256": "ab".repeat(32) },
            });
          },
        })
      );
      assert.equal(response.status, 206, range);
      assert.equal(await response.text(), "menu");
      assert.equal(response.headers.get("x-evermatter-sha256"), "ab".repeat(32));
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("content-disposition"), "attachment");
      assert.equal(response.headers.get("content-security-policy"), "sandbox");
    }
    const { familyId, grantId, tenantId } = EXAMPLE_LOGIN;
    const selected = [{ familyId, grantId }, EXAMPLE_CONFIG.acceptedResources];
    assert.deepEqual(selectors, [selected, selected]);
    // The browser's downloads spend `media-download`, so agents never use up the owner's budget.
    const limit = [EXOMEM_RATE_LIMITS.mcpIdentity, `${tenantId}:agent-download`];
    assert.deepEqual(limits, [limit, limit]);
    assert.equal(proofs.size, 2, "each GET gets its own proof");
    for (const token of proofs) {
      const proof = await jwtVerify(token, createPublicKey(EXAMPLE_SIGNING_KEY), {
        issuer: example.resource,
        audience: "exomem-cloud-origin",
        currentDate: new Date(example.signed_at * 1000),
      });
      assert.equal(proof.payload.purpose, "download");
      assert.equal(
        proof.payload.target_sha256,
        createHash("sha256").update(example.path, "utf8").digest("hex")
      );
    }
  });

  it("refuses a ticket that is forged, altered, too long or for another path before any lookup", async () => {
    const claims = JSON.parse(example.payload) as Record<string, unknown>;
    const { exp, ...noEnd } = claims;
    const altered = (payload: string) =>
      agentTicket(payload, example.path, ticketKey(example.payload));
    const oneByte = example.payload.replace(String(exp), String(EXAMPLE_EXPIRES_AT + 1));
    assert.notEqual(oneByte, example.payload);
    // Genuine in every other way: the padding is JSON white space, and the key covers it.
    const long = agentTicket(example.payload + " ".repeat(max_ticket_chars / 2));
    assert.ok(long.length > max_ticket_chars);
    const cases: Array<[string, string]> = [
      ["a MAC of zeros", `${example.fetch_ticket.slice(0, -64)}${"0".repeat(64)}`],
      ["one payload byte altered", altered(oneByte)],
      ["another cell in the payload", altered(example.payload.replace(EXAMPLE_LOGIN.cellId, CELL))],
      ["too long", long],
      ["for another path", agentTicket(example.payload, "Knowledge Base/other.txt")],
      [
        "for the percent-encoded path",
        agentTicket(example.payload, encodeURIComponent(example.path)),
      ],
      [
        "another Ed25519 key",
        agentTicket(example.payload, example.path, ticketKey(example.payload, privateKey)),
      ],
      ["the control-plane key", agentTicket(example.payload, example.path, CONTROL_PLANE_KEY)],
      [
        "a ticket key made from the control-plane key",
        agentTicket(
          example.payload,
          example.path,
          createHmac("sha256", CONTROL_PLANE_KEY)
            .update(`${key_label}\0${example.payload}`)
            .digest()
        ),
      ],
      [
        "a ticket key with no label",
        agentTicket(
          example.payload,
          example.path,
          sign(null, Buffer.from(example.payload), EXAMPLE_SIGNING_KEY)
        ),
      ],
      ["a sixth field", agentTicket(JSON.stringify({ ...claims, path: example.path }))],
      ["no end", agentTicket(JSON.stringify(noEnd))],
      ["an end that is text", agentTicket(JSON.stringify({ ...claims, exp: String(exp) }))],
      ["a payload that is not JSON", agentTicket("not json")],
      [
        "hexadecimal in capitals",
        `${ticket_prefix}${example.fetch_ticket.slice(ticket_prefix.length).toUpperCase()}`,
      ],
      ["a third part", `${example.fetch_ticket}:${"0".repeat(64)}`],
      ["no MAC", example.fetch_ticket.slice(0, -65)],
      ["a prefix alone", ticket_prefix],
    ];
    for (const [name, ticket] of cases) {
      const response = await handleCloudDownloadRequest(agentRequest(ticket), untouched(name));
      await refuses(response, 401, "DOWNLOAD_TICKET_INVALID", name);
    }
    const moved = await handleCloudDownloadRequest(
      agentRequest(undefined, `?${new URLSearchParams({ path: "Knowledge Base/other.txt" })}`),
      untouched("the ticket on another path")
    );
    await refuses(moved, 401, "DOWNLOAD_TICKET_INVALID", "the ticket on another path");
  });

  it("serves a ticket until its end and refuses it from that second on, before any lookup", async () => {
    mock.timers.setTime((EXAMPLE_EXPIRES_AT - 1) * 1000);
    const last = await handleCloudDownloadRequest(
      agentRequest(),
      agentDeps({ fetchCell: async () => new Response("menu") })
    );
    assert.equal(last.status, 200);
    await last.text();
    mock.timers.setTime(EXAMPLE_EXPIRES_AT * 1000);
    const expired = await handleCloudDownloadRequest(agentRequest(), untouched("expired"));
    await refuses(expired, 401, "DOWNLOAD_TICKET_INVALID", "expired");
  });

  it("needs one path and no browser ticket beside it", async () => {
    const both = new URLSearchParams({ path: example.path, ticket: "x" });
    const twice = new URLSearchParams([
      ["path", example.path],
      ["path", example.path],
    ]);
    const cases: Array<[string, string, string]> = [
      ["a browser ticket beside it", `?${both}`, "AMBIGUOUS_CREDENTIAL"],
      [
        "an agent ticket in both places",
        `?${new URLSearchParams({ path: example.path, ticket: example.fetch_ticket })}`,
        "AMBIGUOUS_CREDENTIAL",
      ],
      ["no path", "", "PATH_REQUIRED"],
      ["an empty path", "?path=", "PATH_REQUIRED"],
      ["two paths", `?${twice}`, "PATH_REQUIRED"],
    ];
    for (const [name, search, error] of cases) {
      const response = await handleCloudDownloadRequest(
        agentRequest(undefined, search),
        untouched(name)
      );
      await refuses(response, 400, error, name);
    }
  });

  it("stops at the login: revoked, or another tenant's or cell's than the ticket's", async () => {
    const cases: Array<[string, ActiveCloudOAuthLogin | null]> = [
      ["revoked, blocked or deleting", null],
      ["another tenant", { ...EXAMPLE_LOGIN, tenantId: ACCESS.tenantId.replace("6f", "7a") }],
      ["another cell", { ...EXAMPLE_LOGIN, cellId: CELL }],
    ];
    for (const [name, login] of cases) {
      const response = await handleCloudDownloadRequest(
        agentRequest(),
        agentDeps({ findLogin: async () => login })
      );
      await refuses(response, 401, "DOWNLOAD_TICKET_INVALID", name);
    }
  });

  it("works in its own place only, as the browser's ticket does", async () => {
    const noCredential = agentDeps({
      findAccessToken: async () => null,
      findServiceCredential: async () => null,
      findLogin: async () => assert.fail("no login may be looked up"),
    });
    const authorization = `Bearer ${example.fetch_ticket}`;
    const mcp = await handleCloudMcpRequest(
      new Request("http://gateway.invalid/mcp", {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      noCredential
    );
    await refuses(mcp, 401, "ACCESS_TOKEN_INVALID", "/mcp");
    const upload = await handleCloudUploadRequest(
      new Request("http://gateway.invalid/upload", {
        method: "POST",
        headers: { authorization },
        body: "bytes",
      }),
      noCredential
    );
    await refuses(upload, 401, "UPLOAD_HANDOFF_UNAVAILABLE", "/upload");

    const inQuery = new URLSearchParams({ path: example.path, ticket: example.fetch_ticket });
    const asBrowser = await handleCloudDownloadRequest(
      new Request(`http://gateway.invalid/download?${inQuery}`),
      noCredential
    );
    await refuses(asBrowser, 401, "DOWNLOAD_TICKET_INVALID", "an agent ticket in the address");

    const { tenantId, cellId, familyId, grantId } = EXAMPLE_LOGIN;
    const browserTicket = signDownloadTicket(
      { tenantId, cellId, familyId, grantId, path: example.path },
      CONTROL_PLANE_KEY
    );
    const asAgent = await handleCloudDownloadRequest(agentRequest(browserTicket), noCredential);
    await refuses(asAgent, 401, "ACCESS_TOKEN_INVALID", "a browser ticket as a bearer");
  });

  it("checks uploads, then the rate limit, then the login, then the cell's state", async () => {
    const uploadsOff = await handleCloudDownloadRequest(
      agentRequest(),
      untouched("uploads off", { config: { ...EXAMPLE_CONFIG, uploadCells: new Set([CELL]) } })
    );
    await refuses(uploadsOff, 404, "NOT_FOUND", "uploads off");

    const limited = await handleCloudDownloadRequest(
      agentRequest(),
      untouched("limited", { takeRateLimit: async () => false })
    );
    await refuses(limited, 429, "RATE_LIMITED", "limited");

    const stopped = { ...EXAMPLE_LOGIN, cellDesiredState: "stopped" as const };
    const notReady = await handleCloudDownloadRequest(
      agentRequest(),
      agentDeps({ findLogin: async () => stopped })
    );
    await refuses(notReady, 503, "CELL_NOT_READY", "a stopped cell");
    const notItsLogin = await handleCloudDownloadRequest(
      agentRequest(),
      agentDeps({ findLogin: async () => ({ ...stopped, cellId: CELL }) })
    );
    await refuses(notItsLogin, 401, "DOWNLOAD_TICKET_INVALID", "the login is checked first");
  });

  it("waits for a media slot, which MCP calls never need", async () => {
    const open = await handleCloudDownloadRequest(
      agentRequest(),
      agentDeps({
        maxMediaDownloads: 1,
        fetchCell: async () => new Response(new ReadableStream({ pull: () => undefined })),
      })
    );
    assert.equal(open.status, 200);

    const full = await handleCloudDownloadRequest(
      agentRequest(),
      agentDeps({
        maxMediaDownloads: 1,
        findLogin: async () => assert.fail("a full pool looks up no login"),
      })
    );
    assert.match(full.headers.get("retry-after") ?? "", /^\d+$/);
    await refuses(full, 429, "RATE_LIMITED", "a full pool");

    // The process's pool holds both kinds.
    const browserTicket = signDownloadTicket(
      {
        tenantId: EXAMPLE_LOGIN.tenantId,
        cellId: EXAMPLE_LOGIN.cellId,
        familyId: EXAMPLE_LOGIN.familyId,
        grantId: EXAMPLE_LOGIN.grantId,
        path: "a.mp4",
      },
      CONTROL_PLANE_KEY
    );
    const seek = (maxMediaDownloads: number) =>
      handleCloudDownloadRequest(
        new Request(
          `http://gateway.invalid/download?${new URLSearchParams({ path: "a.mp4", ticket: browserTicket })}`,
          { headers: { range: "bytes=2-5" } }
        ),
        agentDeps({
          maxMediaDownloads,
          findLogin: async () => ({
            ...EXAMPLE_LOGIN,
            clientId: "exomem-home",
            firstParty: true,
            client: { ...EXAMPLE_LOGIN.client, admissionMode: "first_party" },
          }),
          fetchCell: async () => new Response("cdef", { status: 206 }),
        })
      );
    await refuses(await seek(1), 429, "RATE_LIMITED", "a browser seek while an agent downloads");

    const mcp = await handleCloudMcpRequest(
      new Request(`http://gateway.invalid${EXAMPLE_CONFIG.mcpPath}`, {
        method: "POST",
        headers: { authorization: `Bearer ${"a".repeat(43)}`, "content-type": "application/json" },
        body: "{}",
      }),
      deps({
        config: EXAMPLE_CONFIG,
        findAccessToken: async () => AGENT_ACCESS,
        recordAppUse: async () => undefined,
        serviceNoticeHeader: async () => null,
        fetchCell: async () => new Response("served"),
      })
    );
    assert.equal(await mcp.text(), "served");

    await open.body?.cancel();
    const served = await seek(1);
    assert.equal(served.status, 206, "the browser gets the slot that the agent gave back");
    await served.text();
    const after = await handleCloudDownloadRequest(
      agentRequest(),
      agentDeps({ maxMediaDownloads: 1, fetchCell: async () => new Response("menu") })
    );
    assert.equal(after.status, 200, "a finished download gives its slot back");
    await after.text();

    // One customer's agents hold their four slots. The owner still seeks in the browser.
    const stream = () =>
      handleCloudDownloadRequest(
        agentRequest(),
        agentDeps({
          maxMediaDownloads: 16,
          fetchCell: async () => new Response(new ReadableStream({ pull: () => undefined })),
        })
      );
    const held = [await stream(), await stream(), await stream(), await stream()];
    assert.deepEqual(
      held.map((response) => response.status),
      [200, 200, 200, 200]
    );
    await refuses(await stream(), 429, "RATE_LIMITED", "a fifth agent download");
    const watching = await seek(16);
    assert.equal(watching.status, 206, "agents never take the browser's slots");
    await watching.text();
    await Promise.all(held.map((response) => response.body?.cancel()));
  });

  it("keeps the media slot of a caller who left until the login lookup ends", async () => {
    const caller = new AbortController();
    const looking = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<typeof EXAMPLE_LOGIN>();
    const left = handleCloudDownloadRequest(
      new Request(agentRequest(), { signal: caller.signal }),
      agentDeps({
        maxMediaDownloads: 1,
        findLogin: () => {
          looking.resolve();
          return lookup.promise;
        },
        fetchCell: async () => assert.fail("a caller who left reaches no cell"),
      })
    );
    await looking.promise;
    caller.abort();
    const next = () =>
      handleCloudDownloadRequest(
        agentRequest(),
        agentDeps({ maxMediaDownloads: 1, fetchCell: async () => new Response("menu") })
      );
    await refuses(await next(), 429, "RATE_LIMITED", "the lookup still runs");
    lookup.resolve(EXAMPLE_LOGIN);
    await left;
    assert.equal(await (await next()).text(), "menu");
  });

  it("never writes the ticket or its key to a log", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      mock.method(console, level, (...args: unknown[]) => {
        lines.push(inspect(args, { depth: null, maxStringLength: null, showHidden: true }));
      });
    }
    const send = async (overrides: Partial<CloudGatewayDependencies>, search?: string) => {
      const response = await handleCloudDownloadRequest(
        agentRequest(undefined, search),
        agentDeps(overrides)
      );
      await response.text();
      return response.status;
    };
    assert.equal(await send({ fetchCell: async () => new Response("menu") }), 200);
    assert.equal(await send({}, "?path=other"), 401);
    assert.equal(await send({ findLogin: async () => null }), 401);
    const failing = async () => {
      throw new Error(`connect refused for ${example.fetch_ticket}`);
    };
    assert.equal(await send({ fetchCell: failing }), 503);
    // This refusal logs a line of its own, so the capture is known to work.
    const badNamespace = { ...EXAMPLE_LOGIN, cellNamespace: `evm-cell-${CELL}` };
    assert.equal(await send({ findLogin: async () => badNamespace }), 500);

    assert.ok(lines.length > 0, "the console capture recorded nothing");
    for (const secret of [example.mac_hex, example.key_hex, example.fetch_ticket]) {
      assert.equal(lines.filter((line) => line.includes(secret)).length, 0);
    }
  });
});
