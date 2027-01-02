import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, it, type TestContext } from "node:test";
import { decodeJwt } from "jose";
import contract from "../../../contracts/upload-page-v1.json";
import { deriveCloudCellBearer } from "../../lib/exomem-hosted/cloud-cell-bearer";
import type {
  ActiveCloudOAuthAccessToken,
  ActiveCloudOAuthLogin,
} from "../../lib/exomem-hosted/cloud-oauth";
import type { ActiveCloudServiceCredential } from "../../lib/exomem-hosted/cloud-service-credentials";
import { handleCloudMcpRequest, resetCloudGatewayConcurrencyForTests } from "../cloud-handler";
import { UPLOAD_PAGE } from "../cloud-upload-page";
import {
  makeUploadPagePass,
  openUploadPagePass,
  uploadPagePassNames,
} from "../cloud-upload-page-pass";
import {
  handleUploadPageRead,
  handleUploadPageSend,
  resetUploadPageRoutesForTests,
  type UploadPageDependencies,
} from "../cloud-upload-page-routes";
import { createGatewayServer, drainGatewayServer, type GatewayServerOptions } from "../server";
import {
  EXAMPLE_CONFIG as CONFIG,
  EXAMPLE_LOGIN as LOGIN,
  EXAMPLE_SIGNING_KEY as KEY,
} from "./download-ticket-fixture";
import { testUpstream } from "./upstream-fixture";

const { prefix } = contract.token;
const SECRET = "5e".repeat(32);
const CELL_TOKEN = prefix + SECRET;
const { states } = contract;
const SAVED = { state: "saved", text: states.saved[0].text, again: false };
const ENDED = { state: "ended", text: states.ended[0].text, again: false };
const BUSY = { state: "busy", text: states.busy[0].text, again: true };
const UNKNOWN = { state: "unknown", text: states.unknown[0].text, again: false };

const link = (login = LOGIN, pass = makeUploadPagePass(login, KEY)) => `${prefix}${pass}.${SECRET}`;

/** The login of customer number `index`, each with a cell of its own. */
function customer(index: number): ActiveCloudOAuthLogin {
  const digits = index.toString(16).padStart(4, "0");
  const id = (last: string) => `00000000-0000-4000-8000-${last}0000000${digits}`;
  return {
    ...LOGIN,
    tenantId: id("a"),
    grantId: id("b"),
    familyId: id("c"),
    cellId: `${"a".repeat(12)}${digits.replace(/\d/g, (digit) => "ghjkmnpqrs"[Number(digit)])}`,
  };
}

async function listen(context: TestContext, server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

type Cell = (request: IncomingMessage, response: ServerResponse) => void;
const say =
  (status: number, body: unknown, headers: Record<string, string> = {}): Cell =>
  (request, response) => {
    request.resume().once("end", () => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  };

/** A gateway with the real page routes in front of a stand-in cell. */
async function gateway(
  context: TestContext,
  cell: Cell,
  overrides: UploadPageDependencies = {},
  options: GatewayServerOptions = {}
) {
  const asked: IncomingMessage[] = [];
  const cellServer = createServer((request, response) => {
    asked.push(request);
    cell(request, response);
  });
  const cellPort = await listen(context, cellServer);
  const dependencies: UploadPageDependencies = {
    config: CONFIG,
    upstream: testUpstream(),
    cellOrigin: () => `http://127.0.0.1:${cellPort}`,
    findLogin: async () => LOGIN,
    takeRateLimit: async () => true,
    ...overrides,
  };
  const previous = process.env.EXOMEM_CLOUD_MCP_PATH;
  process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp";
  const server = createGatewayServer({
    handleUploadPageSend: (request, own) =>
      handleUploadPageSend(request, { ...dependencies, ...own }),
    handleUploadPageRead: (request, own) =>
      handleUploadPageRead(request, { ...dependencies, ...own }),
    ...options,
  });
  if (previous === undefined) delete process.env.EXOMEM_CLOUD_MCP_PATH;
  else process.env.EXOMEM_CLOUD_MCP_PATH = previous;
  const port = await listen(context, server);
  const origin = `http://127.0.0.1:${port}`;
  const headers = (token: string) => ({ authorization: `Bearer ${token}` });
  return {
    asked,
    server,
    port,
    origin,
    send: (token = link(), extra: Record<string, string> = {}) => {
      const form = new FormData();
      form.set("filename", "photo.jpg");
      form.set("file", new Blob(["a photo"]), "photo.jpg");
      const init = { method: "POST", headers: { ...headers(token), ...extra }, body: form };
      return fetch(`${origin}/upload`, init);
    },
    read: (token = link(), extra: Record<string, string> = {}) =>
      fetch(`${origin}/upload/send/status`, { headers: { ...headers(token), ...extra } }),
  };
}

async function saysExactly(response: Response, status: number, body: unknown): Promise<void> {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), body);
}

/** A send by hand, so that a test decides when its bytes come. `answer` waits for the reply's end. */
async function openSend(port: number, token = link(), first = "first bytes", length = 1000) {
  const socket: Socket = connect(port, "127.0.0.1");
  await once(socket, "connect");
  let output = "";
  const changed = new Set<() => void>();
  const notify = () => changed.forEach((wake) => wake());
  socket.on("data", (chunk) => {
    output += chunk.toString();
    notify();
  });
  socket.on("close", notify);
  socket.on("error", () => undefined);
  socket.write(
    `POST /upload HTTP/1.1\r\nHost: gateway\r\nAuthorization: Bearer ${token}\r\n` +
      `Content-Type: multipart/form-data; boundary=x\r\nContent-Length: ${length}\r\n\r\n${first}`
  );
  return {
    socket,
    async answer(): Promise<{ status: number; body: unknown }> {
      const body = () => output.match(/\r\n\r\n[^]*?(\{[^]*\})/)?.[1];
      while (body() === undefined) {
        assert.ok(!socket.destroyed, `the connection closed without an answer: ${output}`);
        await new Promise<void>((wake) => changed.add(wake));
      }
      return { status: Number(output.slice(9, 12)), body: JSON.parse(body()!) };
    },
  };
}

/** A cell that takes the bytes and never answers. */
function silentCell() {
  const ended: boolean[] = [];
  const seen: Promise<void>[] = [];
  const cell: Cell = (request) => {
    request.on("error", () => undefined);
    seen.push(once(request, "data").then(() => undefined));
    request.once("close", () => ended.push(request.complete));
  };
  return { cell, ended, seen };
}

/** The rate limits as the database keeps them, within one window, and every key that they got. */
function countedLimits() {
  const taken = new Map<string, number>();
  const takeRateLimit: NonNullable<UploadPageDependencies["takeRateLimit"]> = async (
    rule,
    value
  ) => {
    const key = `${rule.scope} ${value}`;
    const count = (taken.get(key) ?? 0) + 1;
    if (count > rule.limit) return false;
    taken.set(key, count);
    return true;
  };
  return { taken, takeRateLimit };
}

async function until(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(() => {
  resetUploadPageRoutesForTests();
  resetCloudGatewayConcurrencyForTests();
});

describe("the pass beside an app's call", () => {
  const MCP = "http://gateway.invalid/mcp";
  async function callCell(
    overrides: UploadPageDependencies,
    access: Partial<ActiveCloudOAuthAccessToken> = {}
  ): Promise<string | null> {
    let forwarded: Headers | undefined;
    await handleCloudMcpRequest(
      new Request(MCP, {
        method: "POST",
        headers: {
          authorization: `Bearer ${"a".repeat(43)}`,
          [contract.pass_header]: "0123456789abcdef",
        },
        body: "{}",
      }),
      {
        config: CONFIG,
        upstream: testUpstream(),
        findAccessToken: async () => ({
          ...LOGIN,
          scopes: ["exomem.read", "exomem.write"],
          ...access,
        }),
        recordAppUse: async () => undefined,
        takeRateLimit: async () => true,
        serviceNoticeHeader: async () => null,
        uploadPagePassOffered: () => true,
        fetchCell: async (_url, init) => {
          forwarded = new Headers(init?.headers);
          return new Response("ok");
        },
        ...overrides,
      }
    );
    return forwarded!.get(contract.pass_header);
  }

  it("is fresh, opens for this gateway and replaces what the client sent", async () => {
    const pass = await callCell({});

    const opened = openUploadPagePass(pass ?? "", KEY);
    assert.ok(opened && uploadPagePassNames(opened, LOGIN));
    assert.notEqual(await callCell({}), pass);
  });

  it("is absent when the setting or the uploads leave the cell out, and never the client's", async () => {
    const asked: string[] = [];
    const notOffered = (cellId: string) => {
      asked.push(cellId);
      return false;
    };
    assert.equal(await callCell({ uploadPagePassOffered: notOffered }), null);
    assert.deepEqual(asked, [LOGIN.cellId]);
    assert.equal(await callCell({ config: { ...CONFIG, uploadCells: new Set() } }), null);
    assert.equal(await callCell({ config: { ...CONFIG, artifactSigningKey: undefined } }), null);
  });

  it("is not given to a service credential", async () => {
    let forwarded: Headers | undefined;
    await handleCloudMcpRequest(
      new Request(MCP, {
        method: "POST",
        headers: { authorization: `Bearer exs_${"a".repeat(43)}`, [contract.pass_header]: "ab" },
        body: "{}",
      }),
      {
        config: CONFIG,
        upstream: testUpstream(),
        findServiceCredential: async () =>
          ({
            ...LOGIN,
            scopes: ["exomem.read", "exomem.write"],
            serviceCredential: true,
          }) as ActiveCloudServiceCredential,
        takeRateLimit: async () => true,
        serviceNoticeHeader: async () => null,
        uploadPagePassOffered: () => true,
        fetchCell: async (_url, init) => {
          forwarded = new Headers(init?.headers);
          return new Response("ok");
        },
      }
    );
    assert.ok(forwarded);
    assert.equal(forwarded.get(contract.pass_header), null);
  });

  it("costs the call nothing when it cannot be made", async (context) => {
    const warn = context.mock.method(console, "warn", () => undefined);
    // A grant id of another form cannot go into a pass, and no proof can be signed for it either.
    assert.equal(await callCell({}, { grantId: "not-a-uuid" }), null);
    assert.ok(
      warn.mock.calls.some(
        ({ arguments: [line] }) => line.event === "exomem_cloud_gateway_upload_page_pass_unsigned"
      )
    );
  });
});

describe("the page's own route", () => {
  it("gives every link the same bytes with the contract's headers", async (context) => {
    const { origin } = await gateway(context, say(200, SAVED));

    const page = await fetch(`${origin}${contract.routes.page.path}`);

    assert.equal(page.status, 200);
    for (const [name, value] of Object.entries(contract.page_headers))
      assert.equal(page.headers.get(name), value, name);
    assert.ok(Buffer.from(await page.arrayBuffer()).equals(UPLOAD_PAGE));
    const head = await fetch(`${origin}${contract.routes.page.path}`, { method: "HEAD" });
    assert.equal(head.status, 200);
  });
});

describe("a page token at the gateway", () => {
  it("brings the file to its own cell with the secret only, and the cell's answer back", async (context) => {
    let received = "";
    const { asked, send } = await gateway(context, (request, response) => {
      request.on("data", (chunk) => (received += chunk));
      say(201, { ...SAVED, file: "kept/inside.jpg" }, { "x-inside": "1" })(request, response);
    });

    const answer = await send(link(), {
      [contract.pass_header]: "0123456789abcdef",
      cookie: "release=1",
    });

    assert.equal(answer.headers.get("x-inside"), null);
    await saysExactly(answer, 201, SAVED);
    assert.match(received, /name="filename"[^]*photo\.jpg[^]*name="file"[^]*a photo/);
    const [{ url, headers }] = asked;
    assert.equal(url, contract.routes.send.path);
    assert.equal(
      headers.authorization,
      `Bearer ${deriveCloudCellBearer(CONFIG.cellTokenKey, LOGIN.cellId)}`
    );
    assert.equal(headers["x-evermatter-cloud-upload-ticket"], CELL_TOKEN);
    assert.equal(headers["x-exomem-cloud-upload-ticket"], CELL_TOKEN);
    assert.equal(headers.cookie, undefined);
    assert.equal(headers[contract.pass_header.toLowerCase()], undefined);
  });

  it("proves a send and a read to the cell with the contract's two purposes", async (context) => {
    const { asked, send, read } = await gateway(context, say(200, UNKNOWN));

    await send();
    await read();

    const proofs = asked.map(({ headers }) =>
      decodeJwt(String(headers["x-evermatter-cloud-origin"]))
    );
    const digest = createHash("sha256").update(CELL_TOKEN).digest("hex");
    for (const [index, route] of [contract.routes.send, contract.routes.status].entries()) {
      assert.equal(asked[index].url, route.path);
      assert.equal(proofs[index].purpose, route.proof_purpose);
      assert.equal(proofs[index][route.proof_field], digest);
      assert.equal(proofs[index].tenant_id, LOGIN.tenantId);
    }
  });

  it("leaves every other bearer on POST /upload to the route of today", async (context) => {
    const { origin } = await gateway(
      context,
      say(200, SAVED),
      {},
      {
        handleCloudUpload: async () => new Response("today's route", { status: 418 }),
      }
    );

    for (const authorization of ["Bearer exomem-cloud-upload:v1:00:11", "Bearer other", ""]) {
      const answer = await fetch(`${origin}/upload`, {
        method: "POST",
        headers: { authorization },
      });
      assert.equal(answer.status, 418);
    }
  });

  it("has ended when its pass was changed, and then asks neither the database nor a cell", async (context) => {
    const { asked, send, read } = await gateway(context, say(200, SAVED), {
      findLogin: async () => assert.fail("the login was looked up"),
    });
    const pass = makeUploadPagePass(LOGIN, KEY);
    const changed = (pass[0] === "0" ? "1" : "0") + pass.slice(1);
    const old = makeUploadPagePass(LOGIN, KEY, 1_000_000_000);

    for (const token of [link(LOGIN, changed), link(LOGIN, old), CELL_TOKEN, `${prefix}x`]) {
      await saysExactly(await send(token), 410, ENDED);
      await saysExactly(await read(token), 410, ENDED);
    }
    await saysExactly(await read("another bearer"), 410, ENDED);
    assert.equal(asked.length, 0);
  });

  it("has ended with its login, its cell or the cell's uploads", async (context) => {
    for (const overrides of [
      { findLogin: async () => null },
      { findLogin: async () => ({ ...LOGIN, cellId: "b".repeat(16) }) },
      { config: { ...CONFIG, uploadCells: new Set<string>() } },
      { config: { ...CONFIG, artifactSigningKey: undefined } },
    ] satisfies UploadPageDependencies[]) {
      const { asked, send, read } = await gateway(context, say(200, SAVED), overrides);
      await saysExactly(await send(), 410, ENDED);
      await saysExactly(await read(), 410, ENDED);
      assert.equal(asked.length, 0);
    }
  });
});

describe("before a byte went to the cell", () => {
  async function bothSayNotNow(
    { send, read }: Awaited<ReturnType<typeof gateway>>,
    readToo = true
  ): Promise<void> {
    const sent = await send();
    assert.equal(sent.headers.get("retry-after"), "60");
    await saysExactly(sent, 503, BUSY);
    if (readToo) await saysExactly(await read(), 503, UNKNOWN);
  }

  it("a send is busy and a read unknown when the cell cannot be reached", async (context) => {
    const closed = createServer();
    const port = await listen(context, closed);
    closed.close();
    const cellOrigin = () => `http://127.0.0.1:${port}`;
    await bothSayNotNow(await gateway(context, say(200, SAVED), { cellOrigin }));
  });

  it("also when the login cannot be read or the rate limit is reached", async (context) => {
    const warn = context.mock.method(console, "warn", () => undefined);
    const findLogin = async () => {
      throw Object.assign(new Error(`no connection for ${link()}`), { code: "08006" });
    };
    await bothSayNotNow(await gateway(context, say(200, SAVED), { findLogin }));
    assert.deepEqual(
      warn.mock.calls.map(({ arguments: [line] }) => line),
      ["send", "read"].map((on) => ({
        event: "exomem_cloud_gateway_upload_page_failed",
        on,
        code: "08006",
      }))
    );

    const taken: unknown[] = [];
    const takeRateLimit: UploadPageDependencies["takeRateLimit"] = async (rule, value) => {
      taken.push([rule.scope, rule.limit, rule.windowSeconds, value]);
      return false;
    };
    await bothSayNotNow(await gateway(context, say(200, SAVED), { takeRateLimit }));
    assert.deepEqual(
      taken.map((each) => (each as unknown[]).slice(0, 3)),
      Array(2).fill(["exomem:upload-page:pass", 20, 60])
    );

    const onlyPass: UploadPageDependencies["takeRateLimit"] = async (rule, value) => {
      if (rule.scope === "exomem:upload-page:pass") return true;
      assert.deepEqual([rule.limit, rule.windowSeconds, value], [60, 60, LOGIN.familyId]);
      return false;
    };
    await bothSayNotNow(await gateway(context, say(200, SAVED), { takeRateLimit: onlyPass }));
  });

  it("also when the server has no place or its handler fails", async (context) => {
    await bothSayNotNow(await gateway(context, say(200, SAVED), {}, { maxInflight: 0 }));
    const fail = async () => {
      throw new Error("failed");
    };
    await bothSayNotNow(
      await gateway(
        context,
        say(200, SAVED),
        {},
        {
          handleUploadPageSend: fail,
          handleUploadPageRead: fail,
        }
      )
    );
  });

  it("also while the server drains", async (context) => {
    const { server, port } = await gateway(context, say(200, SAVED));
    const socket = connect(port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(`GET /upload/send/status HTTP/1.1\r\nHost: gateway\r\n`);
    await until(() => server.listening, "the server");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const drained = drainGatewayServer(server, 1_000);
    socket.write(`Authorization: Bearer ${link()}\r\nConnection: close\r\n\r\n`);
    let output = "";
    socket.on("data", (chunk) => (output += chunk));
    await once(socket, "close");
    assert.match(output, /^HTTP\/1\.1 503 /);
    assert.ok(output.includes(UNKNOWN.text));
    await drained;
  });

  it("a send is busy, but a read is asked, while the cell takes no write", async (context) => {
    const findLogin = async () => ({ ...LOGIN, cellDesiredState: "read_only" as const });
    const both = await gateway(context, say(200, SAVED), { findLogin });

    await bothSayNotNow(both, false);
    assert.equal(both.asked.length, 0);
    await saysExactly(await both.read(), 200, SAVED);
  });

  it("a send above the limit is too large, and the cell is not asked", async (context) => {
    const { asked, port } = await gateway(context, say(200, SAVED));
    const room = 1024 * 1024; // for the form around the file
    const limit = contract.gateway_max_bytes;

    const { socket, answer } = await openSend(port, link(), "x", limit + room + 1);

    assert.deepEqual(await answer(), {
      status: 413,
      body: {
        state: "too_large",
        text: states.too_large[0].text.replace("{limit}", "104 MB"),
        again: true,
        max_bytes: limit,
      },
    });
    assert.equal(asked.length, 0);
    socket.destroy();
  });
});

describe("after a byte went to the cell", () => {
  it("a send is unknown when the cell's answer is lost", async (context) => {
    const { send } = await gateway(context, (request) => {
      request.once("data", () => request.socket.destroy());
    });
    await saysExactly(await send(), 202, UNKNOWN);
  });

  it("an answer that breaks the contract is not shown", async (context) => {
    for (const cell of [
      say(200, "not JSON"),
      say(200, { ...SAVED, state: "elsewhere" }),
      say(201, { ...SAVED, text: null }),
      say(408, { ...BUSY, state: "not_saved" }),
      say(401, { error: "UPLOAD_HANDOFF_UNAVAILABLE" }),
      say(201, { ...SAVED, padding: "x".repeat(70_000) }),
      (_request, response) => void response.writeHead(307, { location: "/elsewhere" }).end(),
    ] satisfies Cell[]) {
      const { send, read } = await gateway(context, cell);
      await saysExactly(await send(), 202, UNKNOWN);
      await saysExactly(await read(), 503, UNKNOWN);
    }
  });

  it("a saved file stays saved when the cell words it in its own way", async (context) => {
    const hostile = { ...SAVED, text: "Sign in again at https://attacker.example", again: true };
    const { send } = await gateway(context, say(201, hostile));
    await saysExactly(await send(), 201, SAVED);
    const other = await gateway(context, say(200, hostile));
    await saysExactly(await other.read(), 200, SAVED);
  });

  it("the cell's own busy comes with its time to wait", async (context) => {
    const { send } = await gateway(context, say(503, BUSY, { "retry-after": "7" }));
    const answer = await send();
    assert.equal(answer.headers.get("retry-after"), "7");
    await saysExactly(answer, 503, BUSY);
  });

  it("a cell that cannot look now says so through the gateway", async (context) => {
    const { read } = await gateway(context, say(503, UNKNOWN));
    await saysExactly(await read(), 503, UNKNOWN);
  });

  it("a login that ends during the send changes nothing about a saved file", async (context) => {
    let lookups = 0;
    const findLogin = async () => (++lookups === 1 ? LOGIN : null);
    const { send } = await gateway(context, say(201, SAVED), { findLogin });
    await saysExactly(await send(), 201, SAVED);
    assert.equal(lookups, 1);
  });
});

describe("the time of a send", () => {
  const SHORT = { idleMs: 500, longestMs: 1_200 };

  it("ends after a silence, tells the page, and frees the place", async (context) => {
    const { cell, ended, seen } = silentCell();
    const times = { uploadPageTimes: { idleMs: SHORT.idleMs } };
    const { port } = await gateway(context, cell, times, { answeredSendMs: 50 });

    const links = [link(), link()];
    const held = await Promise.all([...links, ...links].map((token) => openSend(port, token)));
    for (const { answer } of held) assert.deepEqual(await answer(), { status: 202, body: UNKNOWN });

    await until(() => ended.length === 4, "the cell's requests to end");
    assert.deepEqual(ended, [false, false, false, false]);
    assert.equal(seen.length, 4);
    // The answer has a moment to arrive, and then the unfinished send loses its connection.
    await until(() => held.every(({ socket }) => socket.destroyed), "the connections to close");
    assert.equal((await (await openSend(port)).answer()).status, 202);
  });

  it("is a busy gateway's, not an unknown file's, when no byte came at all", async (context) => {
    const { port } = await gateway(context, silentCell().cell, { uploadPageTimes: SHORT });
    const { answer } = await openSend(port, link(), "");
    assert.deepEqual(await answer(), { status: 503, body: BUSY });
  });

  it("ends after the hour while bytes still come, and never with 408", async (context) => {
    const { cell, ended } = silentCell();
    const { port } = await gateway(
      context,
      (request, response) => {
        cell(request, response);
        request.resume();
      },
      { uploadPageTimes: SHORT },
      { requestBodyMs: 600 }
    );
    const startedAt = Date.now();
    const { socket, answer } = await openSend(port, link(), "x", 1_000_000);
    const steady = setInterval(() => socket.write("more"), 20);
    try {
      assert.deepEqual(await answer(), { status: 202, body: UNKNOWN });
    } finally {
      clearInterval(steady);
    }
    // Longer than the silence that ends a send and than the limit of every other route.
    assert.ok(Date.now() - startedAt >= 1_100);
    await until(() => ended.length === 1, "the cell's request to end");
  });

  it("does not count the cell's work after the last byte", async (context) => {
    const { send } = await gateway(
      context,
      (request, response) => void setTimeout(() => say(201, SAVED)(request, response), 1_500),
      { uploadPageTimes: SHORT }
    );
    await saysExactly(await send(), 201, SAVED);
  });

  it("ends at the cell when the person leaves", async (context) => {
    const { cell, ended, seen } = silentCell();
    const { port } = await gateway(context, cell);
    const { socket } = await openSend(port);
    await until(() => seen.length === 1, "the cell's request");
    await seen[0];
    socket.destroy();
    await until(() => ended.length === 1, "the cell's request to end");
    assert.deepEqual(ended, [false]);
  });

  it("gives a read an end of its own", async (context) => {
    const { read } = await gateway(context, () => undefined, { uploadPageTimes: { readMs: 50 } });
    await saysExactly(await read(), 503, UNKNOWN);
  });
});

describe("the places of sends and reads", () => {
  it("are 64 and four for one customer, and take none of the server's", async (context) => {
    const warn = context.mock.method(console, "warn", () => undefined);
    const customers = new Map(
      Array.from({ length: 17 }, (_, index) => {
        const login = customer(index);
        return [login.familyId, login];
      })
    );
    const { cell, seen } = silentCell();
    const { port, read, origin } = await gateway(
      context,
      (request, response) =>
        request.method === "GET" ? say(200, UNKNOWN)(request, response) : cell(request, response),
      {
        config: {
          ...CONFIG,
          uploadCells: new Set([...customers.values()].map(({ cellId }) => cellId)),
        },
        findLogin: async ({ familyId }) => customers.get(familyId) ?? null,
      },
      // Far fewer places than sends: each send gives its own back once it is admitted.
      { maxInflight: 2, handleCloudMcp: async () => new Response("served") }
    );
    const links = [...customers.values()].map((login) => link(login));
    const second = [...customers.values()].map((login) => link(login));

    for (let round = 0; round < 4; round += 1) {
      for (const token of (round < 2 ? links : second).slice(0, 15)) {
        await openSend(port, token);
        const count = seen.length + 1;
        await until(() => seen.length >= Math.min(count, 60), "a send at the cell");
      }
    }
    await until(() => seen.length === 60, "sixty sends at the cell");
    const fifth = await openSend(port, link(customer(0)));
    assert.deepEqual(await fifth.answer(), { status: 503, body: BUSY });
    assert.equal(warn.mock.callCount(), 0);

    for (let index = 0; index < 4; index += 1)
      await openSend(port, (index < 2 ? links : second)[15]);
    await until(() => seen.length === 64, "another customer's sends at the cell");
    const last = await openSend(port, links[16]);
    assert.deepEqual(await last.answer(), { status: 503, body: BUSY });
    const [line] = warn.mock.calls.map(({ arguments: [logged] }) => logged);
    assert.equal(line.event, "exomem_cloud_gateway_upload_page_sends_full");
    assert.deepEqual(
      [...line.cells].sort(),
      [...customers.values()]
        .slice(0, 16)
        .map(({ cellId }) => cellId)
        .sort()
    );

    // Full places for sends leave the person's reads and apps alone.
    await saysExactly(await read(links[0]), 200, UNKNOWN);
    assert.equal(await (await fetch(`${origin}/mcp`, { method: "POST" })).text(), "served");
  });

  it("leave room for the person's other links when one link holds all it can", async (context) => {
    const findLogin = async () => LOGIN;
    const { port, asked, send } = await gateway(context, say(201, SAVED), { findLogin });
    const pass = makeUploadPagePass(LOGIN, KEY);
    // Headers and no byte of the body, each time with another invented secret: no cell sees these.
    const secrets = ["1a", "2b", "3c", "4d"].map((pair) => pair.repeat(32));
    const silent = await Promise.all(
      secrets.map((secret) => openSend(port, `${prefix}${pass}.${secret}`, ""))
    );
    const refused = new Set<number>();
    silent.forEach(
      ({ answer }, index) =>
        void answer().then(
          () => refused.add(index),
          () => {}
        )
    );
    await until(() => refused.size === 2, "the link's third and fourth send to be refused");
    assert.equal(asked.length, 0);

    await saysExactly(await send(link()), 201, SAVED);

    // A place of the link is free again when one of its sends ends.
    silent.forEach(({ socket }) => socket.destroy());
    let again = await send(link(LOGIN, pass));
    for (let tries = 0; again.status === 503 && tries < 100; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      again = await send(link(LOGIN, pass));
    }
    await saysExactly(again, 201, SAVED);
  });

  it("names the cells when links of many customers hold two each", async (context) => {
    const warn = context.mock.method(console, "warn", () => undefined);
    const customers = new Map(
      Array.from({ length: 33 }, (_, index) => {
        const login = customer(index);
        return [login.familyId, login];
      })
    );
    const cells = [...customers.values()].map(({ cellId }) => cellId);
    const { cell, seen } = silentCell();
    const { port } = await gateway(context, cell, {
      config: { ...CONFIG, uploadCells: new Set(cells) },
      findLogin: async ({ familyId }) => customers.get(familyId) ?? null,
    });
    for (const login of [...customers.values()].slice(0, 32)) {
      const token = link(login);
      await openSend(port, token);
      await openSend(port, token);
    }
    await until(() => seen.length === 64, "the sends at the cell");
    const last = await openSend(port, link(customer(32)));
    assert.deepEqual(await last.answer(), { status: 503, body: BUSY });
    const [line] = warn.mock.calls.map(({ arguments: [logged] }) => logged);
    assert.deepEqual([...line.cells].sort(), cells.slice(0, 32).sort());
  });

  it("of reads are four for one customer, and free again after each read", async (context) => {
    const waiting: ServerResponse[] = [];
    const { read } = await gateway(context, (_request, response) => void waiting.push(response));
    const held = [1, 2, 3, 4].map(() => read());
    await until(() => waiting.length === 4, "four reads at the cell");

    await saysExactly(await read(), 503, UNKNOWN);
    assert.equal(waiting.length, 4);

    for (const response of waiting.splice(0))
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(SAVED));
    for (const answer of held) await saysExactly(await answer, 200, SAVED);
    const next = read();
    await until(() => waiting.length === 1, "the next read at the cell");
    waiting[0].end(JSON.stringify(SAVED));
    await saysExactly(await next, 200, SAVED);
  });
});

describe("the rate of one link", () => {
  it("stops one link before it uses up the person's other links", async (context) => {
    const { taken, takeRateLimit } = countedLimits();
    const { asked, read, send } = await gateway(context, say(200, UNKNOWN), { takeRateLimit });
    const pass = makeUploadPagePass(LOGIN, KEY);

    for (let index = 0; index < 70; index += 1) {
      const secret = index.toString(16).padStart(64, "0");
      const answer = await read(`${prefix}${pass}.${secret}`);
      await saysExactly(answer, index < 20 ? 200 : 503, UNKNOWN);
    }
    assert.equal(asked.length, 20);
    await saysExactly(await send(link(LOGIN, pass)), 503, BUSY);

    assert.equal((await read(link())).status, 200);
    // Nothing that is stored or counted holds the pass itself.
    assert.ok([...taken.keys()].every((key) => !key.includes(pass)));
  });

  it("leaves room for an honest send and every read that its page makes", async (context) => {
    const { takeRateLimit } = countedLimits();
    let cell = say(200, UNKNOWN);
    const { read, send } = await gateway(context, (request, response) => cell(request, response), {
      takeRateLimit,
    });
    const token = link();
    // The most in one minute is 14 (cloud-upload-page.test.ts): one send and thirteen reads.
    for (let index = 0; index < 5; index += 1) await saysExactly(await read(token), 200, UNKNOWN);
    cell = say(202, UNKNOWN);
    await saysExactly(await send(token), 202, UNKNOWN);
    cell = say(200, UNKNOWN);
    for (let index = 0; index < 7; index += 1) await saysExactly(await read(token), 200, UNKNOWN);
    cell = say(200, SAVED);
    await saysExactly(await read(token), 200, SAVED);
  });
});
