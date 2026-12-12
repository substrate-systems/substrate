import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

// The Evermatter API mechanism: every /api/exomem route file has a twin under
// /api/evermatter that re-exports the one implementation. Clients move to the
// Evermatter path; the legacy path keeps serving callers that never moved. A
// rewrite cannot do this — handlers learn the prefix a call arrived on from
// request.url (apiPrefixOf in renamed-cookies, oauthPathOf), which a rewrite
// replaces with the legacy path, scoping the cookies it sets wrong.

const EXOMEM_API = path.join(process.cwd(), "src/app/api/exomem");
const EVERMATTER_API = path.join(process.cwd(), "src/app/api/evermatter");

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const CONFIG_EXPORTS = new Set([
  "runtime",
  "dynamic",
  "maxDuration",
  "revalidate",
  "fetchCache",
  "preferredRegion",
]);

// The two cookie movers keep only the former path on purpose: a browser sends a
// path-scoped cookie only to URLs under its path, so an Evermatter copy could
// never receive a former-path cookie to move. Their own source says so.
const FORMER_ONLY = new Set(["access/magic-link/cookies", "cloud/access-log/cookies"]);

/** Every directory holding a route.ts, relative to the tree's root. */
function routeDirs(root: string): string[] {
  const dirs: string[] = [];
  const walk = (dir: string, rel: string): void => {
    if (existsSync(path.join(dir, "route.ts"))) dirs.push(rel);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "__tests__") continue;
      walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name);
    }
  };
  walk(root, "");
  return dirs;
}

/** The HTTP methods and segment config a route file exports, read as text. */
function routeExports(file: string): { methods: string[]; config: Map<string, string> } {
  const source = readFileSync(file, "utf8");
  const methods = new Set<string>();
  for (const match of source.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+([A-Za-z_]+)/g)) {
    if (HTTP_METHODS.has(match[1])) methods.add(match[1]);
  }
  for (const match of source.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of match[1].split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop()!
        .trim();
      if (HTTP_METHODS.has(name)) methods.add(name);
    }
  }
  const config = new Map<string, string>();
  for (const match of source.matchAll(/export\s+const\s+([A-Za-z_]+)\s*=\s*([^;]+);/g)) {
    if (CONFIG_EXPORTS.has(match[1])) config.set(match[1], match[2].trim());
  }
  return { methods: [...methods].sort(), config };
}

describe("/api/evermatter twins of the /api/exomem routes", () => {
  it("serves every exomem route under the evermatter path", () => {
    const exomem = routeDirs(EXOMEM_API);
    assert.ok(exomem.length > 50, "expected the exomem route tree on disk");
    const missing: string[] = [];
    for (const rel of exomem) {
      const twin = path.join(EVERMATTER_API, rel, "route.ts");
      if (FORMER_ONLY.has(rel)) {
        assert.ok(
          !existsSync(twin),
          `${rel}: a former-path-only cookie mover has an Evermatter copy it could never serve`
        );
        continue;
      }
      if (!existsSync(twin)) {
        missing.push(rel);
        continue;
      }
      const twinSource = readFileSync(twin, "utf8");
      assert.ok(
        twinSource.includes(`from "@/app/api/exomem/${rel}/route"`),
        `${twin} must re-export the exomem route, not copy it`
      );
      const expected = routeExports(path.join(EXOMEM_API, rel, "route.ts"));
      const actual = routeExports(twin);
      assert.deepEqual(actual.methods, expected.methods, `${rel}: method exports differ`);
      assert.deepEqual(
        Object.fromEntries(actual.config),
        Object.fromEntries(expected.config),
        `${rel}: segment config differs`
      );
    }
    assert.deepEqual(missing, [], "exomem routes with no evermatter twin");
  });

  it("keeps every evermatter route a twin of an exomem route", () => {
    const strays = routeDirs(EVERMATTER_API).filter(
      (rel) => !existsSync(path.join(EXOMEM_API, rel, "route.ts"))
    );
    assert.deepEqual(strays, [], "evermatter routes with no exomem route behind them");
  });
});

// A capability-guarded route: the token in its URL path is its whole authority,
// checked by the handler with no proxy or middleware in front of /api.
describe("guarded and unguarded routes answer identically under both prefixes", () => {
  process.env.EXOMEM_HOSTED_ALERT_TOKEN_SHA256 ??= "0".repeat(64);

  const params = (token: string) => ({ params: Promise.resolve({ token }) });

  it("refuses an unauthenticated call to a guarded route exactly as at the exomem path", async () => {
    const legacy = await import("../../exomem/alerts/[token]/route");
    const renamed = await import("../alerts/[token]/route");
    // One implementation: the twin re-exports the same function, which is why
    // identical behaviour holds by construction, not by review.
    assert.equal(renamed.POST, legacy.POST);
    const post = (route: typeof legacy, url: string): Promise<Response> =>
      route.POST(
        new NextRequest(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        params("not-a-real-token")
      );
    const legacyResponse = await post(
      legacy,
      "https://substratesystems.io/api/exomem/alerts/not-a-real-token"
    );
    const renamedResponse = await post(
      renamed,
      "https://substratesystems.io/api/evermatter/alerts/not-a-real-token"
    );
    assert.equal(legacyResponse.status, 404);
    assert.equal(renamedResponse.status, legacyResponse.status);
    assert.equal(
      (await renamedResponse.json()).error?.code,
      (await legacyResponse.json()).error?.code
    );
  });

  it("refuses a bad capability on another token route identically", async () => {
    const legacy = await import("../../exomem/cell-deletions/[token]/route");
    const renamed = await import("../cell-deletions/[token]/route");
    const get = (route: typeof legacy, url: string): Promise<Response> =>
      route.GET(new NextRequest(url), params("not-a-real-token"));
    const legacyResponse = await get(
      legacy,
      "https://substratesystems.io/api/exomem/cell-deletions/not-a-real-token"
    );
    const renamedResponse = await get(
      renamed,
      "https://substratesystems.io/api/evermatter/cell-deletions/not-a-real-token"
    );
    assert.equal(legacyResponse.status, 404);
    assert.equal(renamedResponse.status, legacyResponse.status);
    assert.equal(
      (await renamedResponse.json()).error?.code,
      (await legacyResponse.json()).error?.code
    );
  });

  it("answers an unguarded method the same at both prefixes", async () => {
    const legacy = await import("../../exomem/alerts/[token]/route");
    const renamed = await import("../alerts/[token]/route");
    // The shared methodNotFound export answers any wrong method with one fixed
    // body — no credential check — so a whole-body compare holds.
    assert.equal(renamed.GET, legacy.GET);
    const legacyResponse = (await legacy.GET()) as unknown as Response;
    const renamedResponse = (await renamed.GET()) as unknown as Response;
    assert.equal(legacyResponse.status, 404);
    assert.equal(renamedResponse.status, legacyResponse.status);
    assert.deepEqual(await renamedResponse.json(), await legacyResponse.json());
  });
});
