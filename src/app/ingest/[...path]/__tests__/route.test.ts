import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { gzipSync } from "node:zlib";

type Received = { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer };

let received: Received[] = [];
let answer: (response: ServerResponse) => void;

const upstream = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    received.push({
      method: request.method ?? "",
      url: request.url ?? "",
      headers: request.headers,
      body: Buffer.concat(chunks),
    });
    answer(response);
  });
});

let route: typeof import("../route");

function send(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`https://site.example/ingest${path}`, init);
  const handler = route[(init.method ?? "GET") as "GET"];
  return handler(request);
}

before(async () => {
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  process.env.NEXT_PUBLIC_POSTHOG_HOST = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  route = await import("../route");
});

after(() => {
  upstream.closeAllConnections();
  upstream.close();
});

beforeEach(() => {
  received = [];
  answer = (response) => response.end("{}");
});

describe("analytics ingest route", () => {
  it("forwards only the headers the analytics service needs", async () => {
    await send("/e/", {
      method: "POST",
      body: "{}",
      headers: {
        accept: "*/*",
        authorization: "Bearer made-up",
        "content-type": "text/plain",
        cookie: "session=made-up; csrf=made-up",
        origin: "https://site.example",
        referer: "https://site.example/page",
        "user-agent": "Test Browser",
        "x-forwarded-for": "192.0.2.7",
        "x-vercel-id": "made-up",
      },
    });

    const { headers } = received[0];
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.authorization, undefined);
    assert.equal(headers["user-agent"], "Test Browser");
    assert.equal(headers["content-type"], "text/plain");
    assert.equal(headers["x-forwarded-for"], "192.0.2.7");
    // The complete list: fetch itself adds the connection's own headers and three defaults.
    assert.deepEqual(Object.keys(headers).sort(), [
      "accept",
      "accept-encoding",
      "accept-language",
      "connection",
      "content-length",
      "content-type",
      "host",
      "sec-fetch-mode",
      "user-agent",
      "x-forwarded-for",
    ]);
  });

  it("serves each path the SDK uses, with its query and the slash the service expects", async () => {
    const cases: [method: string, path: string, upstreamPath: string][] = [
      ["POST", "/e/?ip=0&compression=gzip-js", "/e/?ip=0&compression=gzip-js"],
      ["POST", "/e", "/e/"],
      ["POST", "/i/v0/e/", "/i/v0/e/"],
      ["POST", "/s/", "/s/"],
      ["POST", "/flags/?v=2", "/flags/?v=2"],
      ["POST", "/i/v1/logs?token=phc_x", "/i/v1/logs?token=phc_x"],
      ["GET", "/api/surveys/?token=phc_x", "/api/surveys/?token=phc_x"],
      ["GET", "/api/early_access_features/", "/api/early_access_features/"],
      ["GET", "/api/product_tours/", "/api/product_tours/"],
      ["GET", "/api/web_experiments/", "/api/web_experiments/"],
      ["GET", "/array/phc_x/config", "/array/phc_x/config"],
      ["GET", "/array/phc_x/config.js", "/array/phc_x/config.js"],
      ["GET", "/static/surveys.js?v=1.396.6", "/static/surveys.js?v=1.396.6"],
      ["GET", "/static/1.396.6/web-vitals.js", "/static/1.396.6/web-vitals.js"],
    ];
    for (const [method, path] of cases) {
      const response = await send(path, { method, body: method === "POST" ? "{}" : undefined });
      assert.equal(response.status, 200, `${method} ${path}`);
    }
    assert.deepEqual(
      received.map(({ method, url }) => [method, url]),
      cases.map(([method, , url]) => [method, url])
    );
  });

  it("answers 404 for any other path or method without a request upstream", async () => {
    const others: [method: string, path: string][] = [
      ["GET", "/api/users/"],
      ["GET", "/api/surveys/1"],
      ["GET", "/static/"],
      ["GET", "/static/../api/users/"],
      ["GET", "/static/%2e%2e/api/users/"],
      ["GET", "/static/..%2fapi%2fusers"],
      ["GET", "/static/.hidden"],
      ["GET", "//other.example/static/surveys.js"],
      ["GET", "/@other.example/static/surveys.js"],
      ["GET", "/e/"],
      ["POST", "/static/surveys.js"],
      ["POST", "/api/surveys/"],
      ["HEAD", "/static/surveys.js"],
      ["PUT", "/e/"],
      ["PATCH", "/e/"],
      ["DELETE", "/e/"],
      ["OPTIONS", "/e/"],
    ];
    for (const [method, path] of others) {
      assert.equal((await send(path, { method })).status, 404, `${method} ${path}`);
    }
    assert.equal(received.length, 0);
  });

  it("passes a compressed body on byte for byte", async () => {
    const body = gzipSync(JSON.stringify({ event: "made-up" }));
    await send("/e/?compression=gzip-js", { method: "POST", body });
    assert.deepEqual(received[0].body, body);
  });

  it("answers 413 for a body over the limit, with or without a declared length", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    const unsized = new ReadableStream({
      start(controller) {
        for (let sent = 0; sent < 5; sent++) controller.enqueue(chunk);
        controller.close();
      },
    });
    const streamed = await send("/e/", {
      method: "POST",
      body: unsized,
      duplex: "half",
    } as RequestInit);
    const declared = await send("/e/", {
      method: "POST",
      body: "{}",
      headers: { "content-length": String(5 * 1024 * 1024) },
    });
    assert.deepEqual([streamed.status, declared.status], [413, 413]);
    assert.equal(received.length, 0);
  });

  it("keeps a script's caching headers and decoded text, and no other header", async () => {
    answer = (response) => {
      response.setHeader("cache-control", "public, max-age=300");
      response.setHeader("content-encoding", "gzip");
      response.setHeader("content-type", "application/javascript");
      response.setHeader("etag", '"v1"');
      response.setHeader("last-modified", "Thu, 01 Jan 2026 00:00:00 GMT");
      response.setHeader("set-cookie", "upstream=1");
      response.setHeader("x-upstream", "1");
      response.end(gzipSync("run();"));
    };
    const response = await send("/static/surveys.js");
    assert.equal(await response.text(), "run();");
    assert.deepEqual(Object.fromEntries(response.headers), {
      "cache-control": "public, max-age=300",
      "content-type": "application/javascript",
      etag: '"v1"',
      "last-modified": "Thu, 01 Jan 2026 00:00:00 GMT",
    });
  });

  it("lets a browser revalidate a cached script", async () => {
    answer = (response) => response.writeHead(304, { etag: '"v1"' }).end();
    const response = await send("/static/surveys.js", { headers: { "if-none-match": '"v1"' } });
    assert.equal(received[0].headers["if-none-match"], '"v1"');
    assert.equal(response.status, 304);
    assert.equal(response.headers.get("etag"), '"v1"');
  });

  it("returns the upstream's error status and body", async () => {
    answer = (response) => response.writeHead(429, { "retry-after": "5" }).end("slow down");
    const response = await send("/e/", { method: "POST", body: "{}" });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "5");
    assert.equal(await response.text(), "slow down");
  });

  it("does not follow or pass on a redirect", async () => {
    answer = (response) => response.writeHead(302, { location: "/e/" }).end();
    const response = await send("/static/surveys.js");
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("location"), null);
    assert.equal(received.length, 1);
  });

  it("answers 504 when the upstream takes too long and 502 when the connection fails", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      // The upstream never answers; its receipt of the request moves the clock past the limit.
      answer = () => mock.timers.tick(10_000);
      assert.equal((await send("/e/", { method: "POST", body: "{}" })).status, 504);
    } finally {
      mock.timers.reset();
    }
    answer = (response) => response.destroy();
    assert.equal((await send("/e/", { method: "POST", body: "{}" })).status, 502);
  });
});
