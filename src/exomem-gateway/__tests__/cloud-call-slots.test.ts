import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import type { ActiveCloudOAuthAccessToken } from "../../lib/exomem-hosted/cloud-oauth";
import { cloudCallCounts, cloudCallLimit, cloudCallSlot } from "../cloud-call-slots";
import {
  handleCloudMcpRequest,
  resetCloudGatewayConcurrencyForTests,
  type CloudGatewayDependencies,
} from "../cloud-handler";
import { createGatewayServer, drainGatewayServer, type GatewayServerOptions } from "../server";
import { testUpstream } from "./upstream-fixture";

// A busy gateway makes a call wait for a slot (share-gateway-slots-per-customer). Every test runs the
// real handler or server; only the cell, the login lookup and, where it says so, the time are stand-ins.

const RESOURCE = "https://cloud.example.test/mcp/v1";
const BEARER = "a".repeat(43);

type Caller = { tenant?: string; app?: string; signal?: AbortSignal };
type Reply = ReadableStreamDefaultController<Uint8Array>;

/**
 * A cell that keeps each reply open until the test ends it, and the callers in the order it met them.
 * Node sends the headers of a reply with its first byte, so a cell behind a real socket sends one.
 */
function slowCell(firstByte = false) {
  const replies: Reply[] = [];
  const reached: string[] = [];
  const rates: string[] = [];
  const dependencies = (access: { tenant: string; app: string }): CloudGatewayDependencies => ({
    upstream: testUpstream(),
    config: {
      mcpUrl: RESOURCE,
      acceptedResources: [RESOURCE],
      mcpPath: "/mcp",
      cellTokenKey: Buffer.alloc(32, 7),
    },
    findAccessToken: async () =>
      ({
        familyId: "family-1",
        grantId: "grant-1",
        userId: "user-1",
        tenantId: access.tenant,
        clientId: access.app,
        resource: RESOURCE,
        scopes: ["exomem.read", "exomem.write"],
        cellId: "aaaaaaaaaaaaaaaa",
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
      }) satisfies ActiveCloudOAuthAccessToken,
    recordAppUse: async () => undefined,
    serviceNoticeHeader: async () => null,
    takeRateLimit: async (_rule, key) => {
      rates.push(key);
      return true;
    },
    fetchCell: (async () => {
      reached.push(`${access.tenant}/${access.app}`);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            replies.push(controller);
            if (firstByte) controller.enqueue(new Uint8Array(1));
          },
        })
      );
    }) as typeof fetch,
  });
  const call = ({ tenant = "tenant-a", app = "app-1", signal }: Caller = {}) =>
    handleCloudMcpRequest(
      new Request("http://gateway.invalid/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${BEARER}` },
        body: "{}",
        signal,
      }),
      dependencies({ tenant, app })
    );
  return { replies, reached, rates, call, dependencies };
}

/** Lets every step that waits only for a promise finish. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The answers that have arrived so far, without waiting for the others. */
function collect(calls: Promise<Response>[]) {
  const answers: (Response | undefined)[] = calls.map(() => undefined);
  calls.forEach((call, index) => void call.then((answer) => (answers[index] = answer)));
  return { answers, statuses: () => answers.map((answer) => answer?.status) };
}

async function assertRefusedForNow(answer: Response): Promise<void> {
  assert.equal(answer.status, 429);
  assert.equal(answer.headers.get("retry-after"), "1");
  assert.deepEqual(await answer.json(), { error: "RATE_LIMITED" });
}

/** One app has exactly its four slots: none was lost, and none was given back twice. */
async function assertFourSlotsFree(caller: Caller): Promise<void> {
  const cell = slowCell();
  const abort = new AbortController();
  const calls = collect(
    Array.from({ length: 5 }, () => cell.call({ ...caller, signal: abort.signal }))
  );
  await settle();
  assert.deepEqual(calls.statuses(), [200, 200, 200, 200, undefined]);
  abort.abort();
  await settle();
}

beforeEach(() => resetCloudGatewayConcurrencyForTests());

describe("a call that waits for a slot", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"] }));
  afterEach(() => mock.timers.reset());

  it("answers all five calls that one app sends at once, and spends each call's rate once", async () => {
    const cell = slowCell();
    const calls = collect(Array.from({ length: 5 }, () => cell.call()));
    await settle();
    assert.deepEqual(calls.statuses(), [200, 200, 200, 200, undefined]);
    mock.timers.tick(700);
    cell.replies[2].close();
    await settle();
    assert.deepEqual(calls.statuses(), [200, 200, 200, 200, 200]);
    assert.equal(cell.reached.length, 5);
    assert.deepEqual(cell.rates, Array(5).fill("tenant-a:app-1"));
    const { refused, waited, longest_wait_ms } = cloudCallCounts();
    assert.deepEqual(refused, { app: 0, tenant: 0, pool: 0, queue: 0, server: 0 });
    assert.deepEqual({ waited, longest_wait_ms }, { waited: 1, longest_wait_ms: 700 });
  });

  it("refuses a call after three seconds, with the time to try again and the limit it met", async () => {
    const cell = slowCell();
    for (let index = 0; index < 4; index += 1) await cell.call();
    const fifth = collect([cell.call()]);
    await settle();
    mock.timers.tick(2_999);
    await settle();
    assert.deepEqual(fifth.statuses(), [undefined]);
    mock.timers.tick(1);
    await settle();
    await assertRefusedForNow(fifth.answers[0]!);
    assert.equal(cell.reached.length, 4, "the refused call never reached the cell");
    assert.deepEqual(cloudCallCounts().refused, {
      app: 1,
      tenant: 0,
      pool: 0,
      queue: 0,
      server: 0,
    });
    // A slot that becomes free later is not given to the refused call.
    cell.replies[0].close();
    await settle();
    assert.equal((await cell.call()).status, 200);
  });

  it("counts the limit of the customer and of the process that refused a call", async () => {
    const cell = slowCell();
    for (let index = 0; index < 8; index += 1) await cell.call({ app: `app-${index % 2}` });
    const ninth = cell.call({ app: "app-9" });
    await settle();
    for (let index = 0; index < 8; index += 1) {
      await cell.call({ tenant: "tenant-b", app: `app-${index % 2}` });
    }
    const other = cell.call({ tenant: "tenant-c" });
    await settle();
    mock.timers.tick(3_000);
    for (const refused of [await ninth, await other]) await assertRefusedForNow(refused);
    assert.deepEqual(cloudCallCounts().refused, {
      app: 0,
      tenant: 1,
      pool: 1,
      queue: 0,
      server: 0,
    });
  });

  it("starts the calls of one app in order of arrival", async () => {
    const cell = slowCell();
    for (let index = 0; index < 4; index += 1) await cell.call();
    const waiting = collect([cell.call(), cell.call(), cell.call()]);
    await settle();
    for (const expected of [
      [200, undefined, undefined],
      [200, 200, undefined],
      [200, 200, 200],
    ]) {
      cell.replies.shift()!.close();
      await settle();
      assert.deepEqual(waiting.statuses(), expected);
    }
  });

  it("serves another app of the same customer while one app's calls wait", async () => {
    const cell = slowCell();
    for (let index = 0; index < 4; index += 1) await cell.call();
    const waiting = collect([cell.call(), cell.call()]);
    await settle();
    assert.equal((await cell.call({ app: "app-2" })).status, 200);
    assert.deepEqual(waiting.statuses(), [undefined, undefined]);
    assert.equal(cloudCallCounts().waited, 2, "a call that starts at once did not wait");
  });

  it("refuses at once when eight calls of one customer wait, and still serves another customer", async () => {
    const cell = slowCell();
    const calls = collect(Array.from({ length: 16 }, (_, i) => cell.call({ app: `app-${i % 4}` })));
    await settle();
    assert.equal(calls.statuses().filter((status) => status === 200).length, 8);
    await assertRefusedForNow(await cell.call({ app: "app-5" }));
    assert.equal(cloudCallCounts().refused.queue, 1);
    assert.equal((await cell.call({ tenant: "tenant-b" })).status, 200);
  });

  it("refuses at once when 32 calls wait in the process", async () => {
    const cell = slowCell();
    const tenants = ["tenant-a", "tenant-b", "tenant-c", "tenant-d"];
    const send = (tenant: string, count: number) =>
      Array.from({ length: count }, (_, i) => cell.call({ tenant, app: `app-${i % 4}` }));
    const open = collect([...send("tenant-a", 8), ...send("tenant-b", 8)]);
    await settle();
    assert.ok(open.statuses().every((status) => status === 200));
    const waiting = collect(tenants.flatMap((tenant) => send(tenant, 8)));
    await settle();
    assert.ok(waiting.statuses().every((status) => status === undefined));
    await assertRefusedForNow(await cell.call({ tenant: "tenant-e" }));
    assert.deepEqual(cloudCallCounts().refused, {
      app: 0,
      tenant: 0,
      pool: 0,
      queue: 1,
      server: 0,
    });
  });

  it("lets customers take turns, so a long line of one never holds up the other", async () => {
    const cell = slowCell();
    const open = (tenant: string, count: number) =>
      Promise.all(
        Array.from({ length: count }, (_, i) => cell.call({ tenant, app: `open-${i % 4}` }))
      );
    await open("tenant-a", 4);
    await open("tenant-b", 4);
    await open("tenant-c", 8);
    const first = cell.replies.slice(0, 8);
    cell.reached.length = 0;
    const waiting = [
      ...Array.from({ length: 6 }, () => cell.call({ tenant: "tenant-a", app: "next" })),
      ...Array.from({ length: 2 }, () => cell.call({ tenant: "tenant-b", app: "next" })),
    ];
    await settle();
    assert.deepEqual(cell.reached, []);
    for (const reply of first.slice(0, 5)) {
      reply.close();
      await settle();
    }
    assert.deepEqual(cell.reached, [
      "tenant-a/next",
      "tenant-b/next",
      "tenant-a/next",
      "tenant-b/next",
      "tenant-a/next",
    ]);
    mock.timers.tick(3_000);
    await Promise.all(waiting);
  });

  it("leaves the line at once when the caller leaves, and makes room for the next call", async () => {
    const cell = slowCell();
    for (let index = 0; index < 4; index += 1) await cell.call();
    const abort = new AbortController();
    const leaver = cell.call({ signal: abort.signal });
    const others = collect(Array.from({ length: 7 }, () => cell.call()));
    await settle();
    await assertRefusedForNow(await cell.call());
    abort.abort();
    assert.equal((await leaver).status, 408);
    const next = collect([cell.call()]);
    await settle();
    assert.deepEqual(next.statuses(), [undefined], "the next call waits instead of being refused");
    cell.replies[0].close();
    await settle();
    assert.equal(others.answers[0]?.status, 200);
    assert.equal(cell.reached.length, 5, "the cell never saw the call of the caller who left");
  });

  it("gives a slot back once when the cell fails, the reply breaks or the caller cancels", async () => {
    const cell = slowCell();
    const failing = (async () => assert.fail("the cell refused the connection")) as typeof fetch;
    const failed = await handleCloudMcpRequest(
      new Request("http://gateway.invalid/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${BEARER}` },
        body: "{}",
      }),
      { ...cell.dependencies({ tenant: "tenant-a", app: "app-1" }), fetchCell: failing }
    );
    // A slot returns when the whole answer is read, an error too.
    assert.deepEqual(await failed.json(), { error: "CELL_NOT_READY" });
    const open = await Promise.all(Array.from({ length: 4 }, () => cell.call()));
    const waiting = collect([cell.call(), cell.call(), cell.call()]);
    await settle();
    cell.replies[0].error(new Error("reply interrupted"));
    await open[1].body!.cancel();
    cell.replies[2].close();
    await settle();
    await open[2].body!.cancel();
    assert.deepEqual(waiting.statuses(), [200, 200, 200]);
    for (const reply of cell.replies.slice(3)) reply.close();
    await settle();
    await assertFourSlotsFree({});
  });

  it("loses no slot when every caller leaves in one step", async () => {
    const cell = slowCell();
    const aborts = Array.from({ length: 12 }, () => new AbortController());
    const calls = collect(aborts.map(({ signal }) => cell.call({ signal })));
    await settle();
    for (const abort of aborts) abort.abort();
    await settle();
    assert.deepEqual(calls.statuses().slice(4), Array(8).fill(408));
    assert.equal(cell.reached.length, 4, "no call started for a caller who was leaving");
    await assertFourSlotsFree({});
  });

  it("ends a started call's wait, so that neither its time nor its caller moves another call", async () => {
    const cell = slowCell();
    for (let index = 0; index < 4; index += 1) await cell.call();
    const abort = new AbortController();
    const waiting = collect([cell.call({ signal: abort.signal })]);
    await settle();
    mock.timers.tick(2_000);
    const later = collect([cell.call(), cell.call()]);
    await settle();
    cell.replies[0].close();
    await settle();
    assert.deepEqual(waiting.statuses(), [200]);
    // The first call would have waited for three seconds now.
    mock.timers.tick(1_000);
    abort.abort();
    cell.replies[1].close();
    await settle();
    assert.deepEqual(later.statuses(), [200, 200]);
    assert.equal(cloudCallCounts().refused.app, 0);
  });

  it("frees the slot that a call got in the step in which its caller left", async () => {
    const slotFor = (abort: AbortController) =>
      cloudCallSlot({ app: "app-1", tenantId: "tenant-a", signal: abort.signal });
    const open = Array.from({ length: 4 }, () => slotFor(new AbortController()));
    for (const slot of open) assert.equal(await slot.take(), "taken");
    const abort = new AbortController();
    const waiting = slotFor(abort).take();
    open[0].release();
    abort.abort();
    assert.equal(await waiting, "left");
    assert.equal(await open[0].take(), "taken");
  });

  it("gives the server slot of a later call to the call of its app that waits for one", async () => {
    let free = 0;
    const server = {
      release: () => void (free += 1),
      take: () => free > 0 && (free -= 1) >= 0,
    };
    const signal = new AbortController().signal;
    const slot = () => cloudCallSlot({ app: "app-1", tenantId: "tenant-a", signal, server });
    const open = Array.from({ length: 4 }, slot);
    for (const call of open) assert.equal(await call.take(), "taken");
    const first = slot().take();
    // Another request uses the server slot that the waiting call gave back.
    assert.equal(server.take(), true);
    open[0].release();
    open[1].release();
    // Two shared slots are free, and the only server slot is the later call's own.
    const second = slot().take();
    assert.equal(await first, "taken");
    mock.timers.tick(3_000);
    assert.equal(await second, "busy");
    assert.equal(cloudCallCounts().refused.server, 1);
  });

  it("bounds both waits of a held call by three seconds together", async () => {
    const signal = new AbortController().signal;
    const held = Array.from({ length: 4 }, () =>
      cloudCallSlot({ app: "app-1", tenantId: "tenant-a", signal })
    );
    for (const slot of held) assert.equal(await slot.take(), "taken");
    const call = cloudCallSlot({ app: "app-1", tenantId: "tenant-a", signal });
    const first = call.take();
    mock.timers.tick(2_000);
    held[0].release();
    assert.equal(await first, "taken");
    // The cell stopped: the call gives its slot back, and another call takes it.
    call.leave();
    assert.equal(await held[0].take(), "taken");
    const second = call.take();
    await settle();
    mock.timers.tick(999);
    assert.equal(await Promise.race([second, settle()]), undefined);
    mock.timers.tick(1);
    assert.equal(await second, "busy");
  });
});

describe("the number of calls that one process serves", () => {
  const previous = process.env.EXOMEM_GATEWAY_MAX_INFLIGHT;
  afterEach(() => {
    if (previous === undefined) delete process.env.EXOMEM_GATEWAY_MAX_INFLIGHT;
    else process.env.EXOMEM_GATEWAY_MAX_INFLIGHT = previous;
  });

  it("is 16 unless one setting from 16 to 64 names another", () => {
    assert.equal(cloudCallLimit({}), 16);
    assert.equal(cloudCallLimit({ EXOMEM_GATEWAY_MAX_INFLIGHT: " " }), 16);
    assert.equal(cloudCallLimit({ EXOMEM_GATEWAY_MAX_INFLIGHT: "16" }), 16);
    assert.equal(cloudCallLimit({ EXOMEM_GATEWAY_MAX_INFLIGHT: "64" }), 64);
    for (const value of ["15", "65", "0", "-16", "16.5", "many"]) {
      process.env.EXOMEM_GATEWAY_MAX_INFLIGHT = value;
      assert.throws(() => createGatewayServer(), /EXOMEM_GATEWAY_MAX_INFLIGHT must be an integer/);
    }
  });

  it("sizes the shared slots too", async () => {
    const serve = async () => {
      resetCloudGatewayConcurrencyForTests();
      const cell = slowCell();
      const abort = new AbortController();
      const calls = collect(
        Array.from({ length: 24 }, (_, i) =>
          cell.call({ tenant: `tenant-${i % 3}`, app: `app-${i % 2}`, signal: abort.signal })
        )
      );
      await settle();
      const served = calls.statuses().filter((status) => status === 200).length;
      abort.abort();
      await settle();
      return served;
    };
    delete process.env.EXOMEM_GATEWAY_MAX_INFLIGHT;
    assert.equal(await serve(), 16);
    process.env.EXOMEM_GATEWAY_MAX_INFLIGHT = "24";
    assert.equal(await serve(), 24);
  });
});

describe("the server's slots while calls wait", () => {
  const previousPath = process.env.EXOMEM_CLOUD_MCP_PATH;
  before(() => {
    process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp";
  });
  after(() => {
    if (previousPath === undefined) delete process.env.EXOMEM_CLOUD_MCP_PATH;
    else process.env.EXOMEM_CLOUD_MCP_PATH = previousPath;
  });

  /** A gateway on a real socket. The `caller` header says who calls, in place of a login. */
  async function gateway(
    cell: ReturnType<typeof slowCell>,
    options: GatewayServerOptions,
    run: (
      call: (caller?: Caller) => Promise<Response>,
      baseUrl: string,
      server: Server
    ) => Promise<void>
  ) {
    const server = createGatewayServer({
      handleCloudMcp: (request, dependencies) => {
        const [tenant, app] = request.headers.get("caller")!.split("/");
        return handleCloudMcpRequest(request, {
          ...cell.dependencies({ tenant, app }),
          ...dependencies,
        });
      },
      ...options,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const call = ({ tenant = "tenant-a", app = "app-1", signal }: Caller = {}) =>
      fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${BEARER}`, caller: `${tenant}/${app}` },
        body: "{}",
        signal,
      });
    try {
      await run(call, baseUrl, server);
    } finally {
      server.closeAllConnections();
      if (server.listening) {
        server.close();
        await once(server, "close");
      }
    }
  }

  it("serves other customers in the slot of a waiting call, then starts it from a freed slot", async () => {
    const cell = slowCell(true);
    await gateway(cell, { maxInflight: 5 }, async (call) => {
      for (let index = 0; index < 4; index += 1) assert.equal((await call()).status, 200);
      const fifth = call();
      await waitFor(() => cloudCallCounts().waited === 1, "the fifth call to wait");
      // The server is full only with the neighbour's call, so the fifth call gave its slot back.
      assert.equal((await call({ tenant: "tenant-b" })).status, 200);
      const sixth = await call({ tenant: "tenant-b" });
      assert.equal(sixth.status, 503);
      assert.equal(sixth.headers.get("retry-after"), "1");
      cell.replies[0].close();
      assert.equal((await fifth).status, 200);
      assert.equal(cloudCallCounts().refused.server, 1);
      // The server has five calls again: the waiting call took a slot of its own.
      assert.equal((await call({ tenant: "tenant-b" })).status, 503);
    });
  });

  it("forgets a waiting call whose client disconnects", async () => {
    const cell = slowCell(true);
    await gateway(cell, {}, async (call) => {
      for (let index = 0; index < 4; index += 1) await call();
      const abort = new AbortController();
      const leaver = assert.rejects(call({ signal: abort.signal }));
      await waitFor(() => cloudCallCounts().waited === 1, "the leaver to wait");
      const next = call();
      await waitFor(() => cloudCallCounts().waited === 2, "the next call to wait");
      abort.abort();
      await leaver;
      await waitFor(() => cloudCallCounts().longest_wait_ms > 0, "the leaver to leave the line");
      cell.replies[0].close();
      assert.equal((await next).status, 200);
      assert.equal(cell.reached.length, 5, "the cell never saw the leaver's call");
    });
  });

  it("answers a waiting call during a drain, and loses no slot when the drain ends", async () => {
    const cell = slowCell(true);
    await gateway(cell, {}, async (call, _baseUrl, server) => {
      for (let index = 0; index < 4; index += 1) await call();
      const calls = [call(), call(), call()];
      await waitFor(() => cloudCallCounts().waited === 3, "three calls to wait");
      const ends = Promise.allSettled(calls.slice(1));
      const drained = drainGatewayServer(server, 1_500);
      cell.replies[0].close();
      assert.equal((await calls[0]).status, 200);
      await drained;
      assert.deepEqual(
        (await ends).map(({ status }) => status),
        ["rejected", "rejected"]
      );
    });
    await settle();
    await assertFourSlotsFree({});
  });

  it("shows an operator the refusals and waits on the readiness answer, and names nobody", async () => {
    const cell = slowCell(true);
    await gateway(cell, { maxInflight: 1 }, async (call, baseUrl) => {
      assert.equal((await call({ tenant: "tenant-secret", app: "app-secret" })).status, 200);
      assert.equal((await call()).status, 503);
      const answer = await fetch(`${baseUrl}/readyz`);
      assert.equal(answer.status, 200);
      const text = await answer.text();
      assert.doesNotMatch(text, /tenant-|app-|secret/);
      const { calls } = JSON.parse(text) as { calls: ReturnType<typeof cloudCallCounts> };
      assert.ok(Date.parse(calls.since) <= Date.now());
      assert.deepEqual(calls, {
        since: calls.since,
        refused: { app: 0, tenant: 0, pool: 0, queue: 0, server: 1 },
        waited: 0,
        longest_wait_ms: 0,
      });
    });
  });
});
