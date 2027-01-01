/**
 * Every operator route refuses a caller who is not the operator, before it reads or changes
 * anything. The routes come from the disk, so a new route is covered on the day it is added, and a
 * route whose gate line is lost fails here even when its result was never used.
 */

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { __setExomemSqlForTests, __setExomemTransactionForTests } from "@/lib/exomem-hosted/db";
import { generateExternalToken } from "@/lib/exomem-hosted/security";

// Rate-limit keys are digested with it.
process.env.EXOMEM_CONTROL_PLANE_KEY ??= Buffer.alloc(32, 7).toString("base64url");

const ADMIN_DIR = path.join(process.cwd(), "src/app/api/exomem/admin");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
// The two operations of the release automation. It may call nothing else here.
const DEPLOY_TOKEN_MAY_CALL = new Set(["PUT cloud-release", "GET cloud-release/rollout"]);

type Handler = (request: Request, context: unknown) => Promise<Response>;

const adminToken = generateExternalToken();
const deployToken = generateExternalToken();
const saved = {
  EXOMEM_ADMIN_TOKEN: process.env.EXOMEM_ADMIN_TOKEN,
  EXOMEM_DEPLOY_TOKEN: process.env.EXOMEM_DEPLOY_TOKEN,
};
let dataAccess: string[] = [];

async function operatorHandlers(): Promise<Array<{ name: string; method: string; handle: Handler }>> {
  const routes = readdirSync(ADMIN_DIR, { recursive: true, encoding: "utf8" })
    .filter((file) => path.basename(file) === "route.ts")
    .sort();
  const handlers = [];
  for (const file of routes) {
    const route = (await import(pathToFileURL(path.join(ADMIN_DIR, file)).href)) as Record<
      string,
      Handler | undefined
    >;
    for (const method of METHODS) {
      const handle = route[method];
      if (handle) handlers.push({ name: `${method} ${path.dirname(file)}`, method, handle });
    }
  }
  return handlers;
}

function call(route: { method: string; handle: Handler }, bearer: string | null): Promise<Response> {
  const request = new Request("https://app.example.test/api/exomem/admin", {
    method: route.method,
    headers: {
      "content-type": "application/json",
      ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
    },
    ...(route.method === "GET" ? {} : { body: "{}" }),
  });
  // A NextRequest adds only this getter to what these routes read.
  Object.defineProperty(request, "nextUrl", { value: new URL(request.url) });
  return route.handle(request, { params: Promise.resolve({}) });
}

describe("operator routes", () => {
  before(() => {
    process.env.EXOMEM_ADMIN_TOKEN = adminToken;
    process.env.EXOMEM_DEPLOY_TOKEN = deployToken;
    __setExomemSqlForTests(async (strings) => {
      const statement = strings.join("?");
      // The gate itself counts attempts; every other statement is the route's own work.
      if (statement.includes("exomem:take-rate-limit")) {
        return { rows: [{ allowed: true }], rowCount: 1 };
      }
      dataAccess.push(statement.trim().slice(0, 80));
      return { rows: [], rowCount: 0 };
    });
    __setExomemTransactionForTests(async () => {
      dataAccess.push("transaction");
      throw new Error("no transaction in this test");
    });
  });

  after(() => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("refuse everyone but the operator, before any data access", async () => {
    const handlers = await operatorHandlers();
    assert.ok(handlers.length > 0, "expected operator routes on disk");
    const strangers = [
      ["no token", null],
      ["a wrong token", generateExternalToken()],
      ["the deploy token", deployToken],
    ] as const;

    const admitted: string[] = [];
    for (const route of handlers) {
      for (const [who, bearer] of strangers) {
        if (bearer === deployToken && DEPLOY_TOKEN_MAY_CALL.has(route.name)) continue;
        dataAccess = [];
        const { status } = await call(route, bearer);
        if (status !== 401 || dataAccess.length > 0) {
          admitted.push(`${route.name} answered ${who} with ${status}`);
        }
      }
      // The operator passes the same gate, so the refusals above come from the token.
      assert.notEqual((await call(route, adminToken)).status, 401, `${route.name} refused the operator`);
    }
    assert.deepEqual(admitted, []);
  });
});
