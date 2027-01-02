import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { Agent, createServer, request as httpRequest } from "node:http";
import { connect, type Socket } from "node:net";
import { after, before, describe, it, type TestContext } from "node:test";
import { createGatewayServer, drainGatewayServer, validateGatewayEnvironment } from "../server";

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function waitFor(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function connectedSocket(port: number) {
  const socket = connect(port, "127.0.0.1");
  await once(socket, "connect");
  return socket;
}

async function readHeaders(socket: ReturnType<typeof connect>): Promise<string> {
  let output = "";
  socket.on("data", (chunk) => {
    output += chunk.toString();
  });
  await waitFor(() => output.includes("\r\n\r\n"), "HTTP response headers");
  return output;
}

describe("standalone Exomem gateway adapter", () => {
  const previousCloudMcpPath = process.env.EXOMEM_CLOUD_MCP_PATH;
  before(() => {
    process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp";
  });
  after(() => {
    if (previousCloudMcpPath === undefined) delete process.env.EXOMEM_CLOUD_MCP_PATH;
    else process.env.EXOMEM_CLOUD_MCP_PATH = previousCloudMcpPath;
  });

  it("refuses to start without the control-plane and fixed transport contract", () => {
    assert.throws(
      () => validateGatewayEnvironment({ DATABASE_URL: "postgres://gateway" }),
      /EXOMEM_CONTROL_PLANE_KEY/
    );
  });

  /** The timers of one length that a server starts, and those of them that it stopped. */
  function timersOf(t: TestContext, milliseconds: number) {
    const started: unknown[] = [];
    const stopped: unknown[] = [];
    const { setTimeout: start, clearTimeout: stop } = globalThis;
    t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof start>) => {
      const timer = start(...args);
      if (args[1] === milliseconds) started.push(timer);
      return timer;
    }) as typeof start);
    t.mock.method(globalThis, "clearTimeout", ((timer: Parameters<typeof stop>[0]) => {
      if (started.includes(timer) && !stopped.includes(timer)) stopped.push(timer);
      stop(timer);
    }) as typeof stop);
    return { started, stopped };
  }

  it("keeps nothing of a request whose client left before its body was complete", async (t) => {
    const [requestBodyMs, answeredSendMs] = [777_001, 777_002];
    const bodies = timersOf(t, requestBodyMs);
    const sends = timersOf(t, answeredSendMs);
    const server = createGatewayServer({
      requestBodyMs,
      answeredSendMs,
      handleUploadPageSend: async () => new Response("busy", { status: 503 }),
    });
    const { port } = new URL(await listen(server));
    const leave = async (path: string, token = "") => {
      const socket = await connectedSocket(Number(port));
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: gateway\r\n${token}Content-Length: 1000\r\n\r\n{`
      );
      await readHeaders(socket);
      socket.destroy();
    };
    try {
      await leave("/nowhere");
      await waitFor(() => bodies.stopped.length === 1, "the end of the body's limit");
      assert.equal(bodies.started.length, 1);

      await leave("/upload", "Authorization: Bearer evermatter-upload-page:ab.cd\r\n");
      await waitFor(() => sends.stopped.length === 1, "the end of the answered send's limit");
      assert.equal(sends.started.length, 1);
      assert.equal(bodies.stopped.length, 2);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("adds no listener to a connection with each request", async (t) => {
    const requestBodyMs = 777_003;
    const timers = timersOf(t, requestBodyMs);
    const server = createGatewayServer({
      requestBodyMs,
      handleCloudMcp: async () => new Response("read nothing"),
    });
    const sockets: Socket[] = [];
    server.on("connection", (socket) => sockets.push(socket));
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const url = await listen(server);
    const counts = new Set<number>();
    try {
      for (let index = 0; index < 40; index += 1) {
        const path = index % 2 ? "/mcp" : "/nowhere";
        const request = httpRequest(`${url}${path}`, { agent, method: "POST" });
        request.end("a body");
        const [answer] = await once(request, "response");
        answer.resume();
        await once(answer, "end");
        // The agent takes the connection back after this turn.
        await new Promise((resolve) => setImmediate(resolve));
        counts.add(sockets[0].listenerCount("close"));
      }
      assert.equal(sockets.length, 1);
      assert.equal(timers.started.length, 40);
      await waitFor(() => timers.stopped.length === 40, "the end of every limit");
      assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, [...counts].join(", "));
    } finally {
      agent.destroy();
      server.closeAllConnections();
      server.close();
    }
  });

  it("cancels a reply whose headers it cannot send, so that the reply gives its slot back", async () => {
    let cancelled = 0;
    const server = createGatewayServer({
      handleCloudMcp: async () =>
        new Response(new ReadableStream({ cancel: () => void (cancelled += 1) }), {
          // `Headers` takes this value and Node refuses to write it.
          headers: { "content-type": "text/\u0001" },
        }),
    });
    const baseUrl = await listen(server);
    try {
      const response = await fetch(`${baseUrl}/mcp`, { method: "POST", body: "{}" });
      assert.equal(response.status, 503);
      assert.equal(cancelled, 1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("serves probes and the Cloud MCP resource with private no-store responses", async () => {
    const server = createGatewayServer({
      handleCloudMcp: async () =>
        new Response("streamed", { headers: { "mcp-session-id": "session" } }),
      handleCloudUpload: async () => new Response("held", { status: 201 }),
      handleCloudUploadSessionSender: async () => new Response("#evermatter\n"),
      handleCloudDownload: async () => new Response("original", { status: 200 }),
    });
    const baseUrl = await listen(server);
    try {
      for (const path of ["/healthz", "/readyz"]) {
        const response = await fetch(`${baseUrl}${path}`);
        assert.equal(response.status, 200);
      }
      const response = await fetch(`${baseUrl}/mcp`, { method: "POST" });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "streamed");
      assert.equal(response.headers.get("mcp-session-id"), "session");
      assert.equal(response.headers.get("cache-control"), "private, no-store, max-age=0");
      assert.equal(response.headers.get("x-vercel-enable-rewrite-caching"), "0");
      assert.equal((await fetch(`${baseUrl}/api/exomem/admin`)).status, 404);
      const upload = await fetch(`${baseUrl}/upload`, { method: "POST" });
      assert.equal(upload.status, 201);
      assert.equal(upload.headers.get("cache-control"), "private, no-store, max-age=0");
      assert.equal((await fetch(`${baseUrl}/upload`)).status, 404);
      assert.equal(
        await (await fetch(`${baseUrl}/upload/sessions/sender`)).text(),
        "#evermatter\n"
      );
      assert.equal(await (await fetch(`${baseUrl}/download?path=a`)).text(), "original");
      assert.equal((await fetch(`${baseUrl}/download`, { method: "POST" })).status, 404);
    } finally {
      server.close();
      await once(server, "close");
    }
  });

  it("serves the Evermatter icon at /favicon.ico so clients do not fall back to the parent domain's", async () => {
    const server = createGatewayServer();
    const baseUrl = await listen(server);
    try {
      const response = await fetch(`${baseUrl}/favicon.ico`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/x-icon");
      const brandKit = readFileSync(
        new URL("../../../public/evermatter/icons/favicon.ico", import.meta.url)
      );
      assert.deepEqual(
        Buffer.from(await response.arrayBuffer()),
        brandKit,
        "the brand-kit favicon"
      );
      const head = await fetch(`${baseUrl}/favicon.ico`, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      assert.equal((await fetch(`${baseUrl}/favicon.ico`, { method: "POST" })).status, 404);
    } finally {
      server.close();
      await once(server, "close");
    }
  });

  // OpenAI verifies the domain of the MCP URL, which this gateway serves, not the web app.
  it("serves the configured OpenAI domain challenge and 404 without one", async () => {
    const original = process.env.OPENAI_APPS_CHALLENGE;
    const server = createGatewayServer();
    const baseUrl = await listen(server);
    try {
      process.env.OPENAI_APPS_CHALLENGE = "domain-proof-test-value";
      const response = await fetch(`${baseUrl}/.well-known/openai-apps-challenge`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/i);
      assert.equal(await response.text(), "domain-proof-test-value");
      const head = await fetch(`${baseUrl}/.well-known/openai-apps-challenge`, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      delete process.env.OPENAI_APPS_CHALLENGE;
      assert.equal((await fetch(`${baseUrl}/.well-known/openai-apps-challenge`)).status, 404);
    } finally {
      if (original === undefined) delete process.env.OPENAI_APPS_CHALLENGE;
      else process.env.OPENAI_APPS_CHALLENGE = original;
      server.close();
      await once(server, "close");
    }
  });

  it("cancels an aborted response stream and frees the inflight slot", async () => {
    let cancelled = false;
    let calls = 0;
    const server = createGatewayServer({
      maxInflight: 1,
      handleCloudMcp: async () => {
        calls += 1;
        if (calls > 1) return new Response("second");
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("first"));
            },
            cancel() {
              cancelled = true;
            },
          })
        );
      },
    });
    const baseUrl = await listen(server);
    const abort = new AbortController();
    try {
      const first = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        signal: abort.signal,
      });
      assert.equal(first.status, 200);
      abort.abort();
      await waitFor(() => cancelled, "stream cancellation");
      const second = await fetch(`${baseUrl}/mcp`, { method: "POST" });
      assert.equal(second.status, 200);
      assert.equal(await second.text(), "second");
    } finally {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    }
  });

  it("does not count a held request against the server's in-flight cap (D5)", async () => {
    let releaseHeld: (() => void) | undefined;
    const cellReturned = new Promise<void>((resolve) => (releaseHeld = resolve));
    let calls = 0;
    const server = createGatewayServer({
      maxInflight: 1,
      handleCloudMcp: async (_request, dependencies) => {
        calls += 1;
        if (calls > 1) return new Response("other tenant");
        // The cloud handler gives the place back when a slot counts the call, before any hold.
        dependencies?.serverSlot?.release();
        await cellReturned;
        return new Response("held");
      },
    });
    const baseUrl = await listen(server);
    try {
      const held = fetch(`${baseUrl}/mcp`, { method: "POST" });
      await waitFor(() => calls === 1, "the held request");
      const other = await fetch(`${baseUrl}/mcp`, { method: "POST" });
      assert.equal(other.status, 200);
      assert.equal(await other.text(), "other tenant");
      releaseHeld?.();
      assert.equal(await (await held).text(), "held");
    } finally {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    }
  });

  it("frees the inflight slot of a download abandoned while the cell is slow", async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const server = createGatewayServer({
      maxInflight: 1,
      handleCloudDownload: async () => {
        calls += 1;
        if (calls === 1) await slow;
        return new Response("original");
      },
    });
    const baseUrl = await listen(server);
    const socket = await connectedSocket(Number(new URL(baseUrl).port));
    try {
      socket.write("GET /download HTTP/1.1\r\nHost: gateway\r\n\r\n");
      await waitFor(() => calls === 1, "the handler to start");
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const next = await fetch(`${baseUrl}/download`);
      assert.equal(next.status, 200);
      assert.equal(await next.text(), "original");
    } finally {
      release();
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    }
  });

  it("returns readiness failure during drain and closes an active stream at the deadline", async () => {
    const server = createGatewayServer({
      handleCloudMcp: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("streaming"));
            },
          })
        ),
    });
    const baseUrl = await listen(server);
    const active = await fetch(`${baseUrl}/mcp`, { method: "POST" });
    assert.equal(active.status, 200);
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const readySocket = await connectedSocket(address.port);
    const started = Date.now();
    const draining = drainGatewayServer(server, 25);
    readySocket.write("GET /readyz HTTP/1.1\r\nHost: gateway.test\r\nConnection: close\r\n\r\n");
    assert.match(await readHeaders(readySocket), /^HTTP\/1\.1 503 /);
    await draining;
    assert.ok(Date.now() - started < 500, "drain must not outlive its deadline");
    await assert.rejects(active.text());
  });

  describe("the time to send an MCP body", () => {
    const unfinished = "POST /mcp HTTP/1.1\r\nHost: gateway\r\nContent-Length: 10\r\n\r\n{";

    async function withGateway(
      handleCloudMcp: NonNullable<Parameters<typeof createGatewayServer>[0]>["handleCloudMcp"],
      run: (baseUrl: string, socket: Awaited<ReturnType<typeof connectedSocket>>) => Promise<void>
    ) {
      const server = createGatewayServer({ maxInflight: 1, mcpBodyMs: 150, handleCloudMcp });
      const baseUrl = await listen(server);
      const socket = await connectedSocket(Number(new URL(baseUrl).port));
      try {
        await run(baseUrl, socket);
      } finally {
        socket.destroy();
        server.closeAllConnections();
        server.close();
        await once(server, "close");
      }
    }

    async function readAll(socket: Awaited<ReturnType<typeof connectedSocket>>): Promise<string> {
      let output = "";
      socket.on("data", (chunk) => {
        output += chunk.toString();
      });
      await once(socket, "close");
      return output;
    }

    it("tells the client 408, ends the cell's request and frees the slot", async () => {
      let signal: AbortSignal | undefined;
      let ended = false;
      await withGateway(
        async (request) => {
          if (signal) return new Response("next");
          signal = request.signal;
          await request.text().finally(() => (ended = true));
          return new Response("never");
        },
        async (baseUrl, socket) => {
          const answer = readAll(socket);
          socket.write(unfinished);
          const text = await answer;
          assert.match(text, /^HTTP\/1\.1 408 /);
          assert.match(text, /connection: close/i);
          assert.match(text, /\{"error":"REQUEST_BODY_UNAVAILABLE"\}/);
          await waitFor(() => signal?.aborted === true, "the request to be aborted");
          await waitFor(() => ended, "the handler to end");
          const next = await fetch(`${baseUrl}/mcp`, { method: "POST", body: "{}" });
          assert.equal(await next.text(), "next");
        }
      );
    });

    it("ends an unfinished request that is still waiting to be admitted", async () => {
      const lookup = Promise.withResolvers<void>();
      let cancelled = false;
      let calls = 0;
      await withGateway(
        async () => {
          calls += 1;
          if (calls > 1) return new Response("next");
          await lookup.promise;
          return new Response(new ReadableStream({ cancel: () => void (cancelled = true) }));
        },
        async (baseUrl, socket) => {
          const answer = readAll(socket);
          socket.write(unfinished);
          assert.match(await answer, /^HTTP\/1\.1 408 /);
          const post = () => fetch(`${baseUrl}/mcp`, { method: "POST", body: "{}" });
          assert.equal((await post()).status, 503, "the running lookup keeps its place");
          lookup.resolve();
          await waitFor(() => cancelled, "the late reply to be cancelled");
          assert.equal(await (await post()).text(), "next");
        }
      );
    });

    it("gives each slot back once, also after replies without a body", async () => {
      const lookup = Promise.withResolvers<void>();
      let waiting = 0;
      await withGateway(
        async (request) => {
          if (request.method === "GET") return new Response(null, { status: 405 });
          waiting += 1;
          if (waiting === 1) await lookup.promise;
          return new Response("served");
        },
        async (baseUrl) => {
          for (let sent = 0; sent < 5; sent += 1)
            assert.equal((await fetch(`${baseUrl}/mcp`)).status, 405);
          const post = () => fetch(`${baseUrl}/mcp`, { method: "POST", body: "{}" });
          const first = post();
          await waitFor(() => waiting === 1, "the first lookup to start");
          assert.equal((await post()).status, 503, "the one slot is taken");
          assert.equal(waiting, 1);
          lookup.resolve();
          assert.equal(await (await first).text(), "served");
        }
      );
    });

    it("delivers the 408 when the handler fails right after it", async () => {
      await withGateway(
        (request) =>
          new Promise((_resolve, reject) => {
            request.signal.addEventListener("abort", () => reject(new Error("gone")));
            setTimeout(() => reject(new Error("lookup failed")), 151);
          }),
        async (_baseUrl, socket) => {
          const answer = readAll(socket);
          socket.write(unfinished);
          assert.match(await answer, /^HTTP\/1\.1 408 [^]*REQUEST_BODY_UNAVAILABLE/);
        }
      );
    });

    it("refuses a request that waits behind another reply on its connection", async () => {
      const first = Promise.withResolvers<Response>();
      let calls = 0;
      const server = createGatewayServer({
        maxInflight: 2,
        mcpBodyMs: 150,
        handleCloudMcp: async () => {
          calls += 1;
          return calls === 1 ? first.promise : new Response("served");
        },
      });
      const base = await listen(server);
      const socket = await connectedSocket(Number(new URL(base).port));
      try {
        const answer = readAll(socket);
        const whole = "POST /mcp HTTP/1.1\r\nHost: gateway\r\nContent-Length: 0\r\n\r\n";
        socket.write(`${whole}${whole}${whole}${whole}`);
        await waitFor(() => calls === 1, "the first request to start");
        // The waiting requests take no slot: the other one is still free.
        const other = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
        assert.equal(`${other.status} ${await other.text()}`, "200 served");
        first.resolve(new Response("first"));
        socket.end();
        assert.match(await answer, /^HTTP\/1\.1 200 [^]*first(?:[^]*HTTP\/1\.1 503 ){3}/);
        assert.equal(calls, 2, "no waiting request reaches a handler");
      } finally {
        socket.destroy();
        server.closeAllConnections();
        server.close();
        await once(server, "close");
      }
    });

    it("serves one request after another on a kept connection", async () => {
      await withGateway(
        async () => new Response("x".repeat(3_000_000)),
        async (_baseUrl, socket) => {
          let received = "";
          socket.setEncoding("latin1").on("data", (chunk: string) => void (received += chunk));
          for (let turn = 1; turn <= 20; turn += 1) {
            socket.write("POST /mcp HTTP/1.1\r\nHost: gateway\r\nContent-Length: 0\r\n\r\n");
            await waitFor(() => received.endsWith("\r\n0\r\n\r\n"), `reply ${turn}`);
            assert.match(received, /^HTTP\/1\.1 200 /);
            received = "";
          }
        }
      );
    });

    it("leaves a request alone once its whole body has arrived, read or not", async () => {
      await withGateway(
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 400));
          return new Response("slow tool");
        },
        async (baseUrl) => {
          const response = await fetch(`${baseUrl}/mcp`, { method: "POST", body: "{}" });
          assert.equal(response.status, 200);
          assert.equal(await response.text(), "slow tool");
        }
      );
    });

    it("leaves a reply that has started alone", async () => {
      await withGateway(
        async () =>
          new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(new TextEncoder().encode("early "));
                await new Promise((resolve) => setTimeout(resolve, 400));
                controller.enqueue(new TextEncoder().encode("reply"));
                controller.close();
              },
            })
          ),
        async (_baseUrl, socket) => {
          let output = "";
          socket.on("data", (chunk) => {
            output += chunk.toString();
          });
          socket.write(unfinished);
          await waitFor(() => output.includes("reply"), "the whole reply");
          assert.match(output, /^HTTP\/1\.1 200 /);
        }
      );
    });
  });

  it("lets Node end no request before the hour that a send of an upload link has", () => {
    const server = createGatewayServer({ handleCloudMcp: async () => new Response("unreachable") });
    assert.equal(server.requestTimeout, 3_660_000);
  });

  it("ends a slow body of every other route at the limit that they had from Node", async (t) => {
    const received = Promise.withResolvers<void>();
    const server = createGatewayServer({
      requestBodyMs: 150,
      handleCloudUpload: async (request) => {
        received.resolve();
        await request.arrayBuffer().catch(() => undefined);
        return new Response("unreachable");
      },
    });
    const { port } = new URL(await listen(server));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const unfinished = (path: string) =>
      `POST ${path} HTTP/1.1\r\nHost: gateway\r\nContent-Length: 10\r\n\r\n{`;

    const upload = await connectedSocket(Number(port));
    upload.write(unfinished("/upload"));
    await received.promise;
    assert.match(await readHeaders(upload), /^HTTP\/1\.1 408 /);

    // This one is answered at once, and its body still does not hold the connection for an hour.
    const unknownPath = await connectedSocket(Number(port));
    unknownPath.write(unfinished("/nowhere"));
    assert.match(await readHeaders(unknownPath), /^HTTP\/1\.1 404 /);
    if (!unknownPath.destroyed) await once(unknownPath, "close");
  });

  it("returns bounded bad-request output when a malformed Host reaches the adapter", async () => {
    const server = createGatewayServer({ handleCloudMcp: async () => new Response("unreachable") });
    await listen(server);
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const socket = await connectedSocket(address.port);
    socket.write(
      "POST /mcp HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    assert.match(await readHeaders(socket), /^HTTP\/1\.1 400 /);
    server.close();
    await once(server, "close");
  });
});
