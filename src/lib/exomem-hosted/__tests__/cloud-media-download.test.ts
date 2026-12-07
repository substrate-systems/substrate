import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { before, describe, it, mock } from "node:test";
import { exomemErrors } from "../errors";

// The download route's host and sign-in behaviour: a stored link must land where the
// session cookie lives, which is where sign-in serves — the public base origin, never
// the product site's own while the two differ. The Postgres integration test covers
// the signed-in path against real tables; these run without a database, so the session,
// rate-limit and cell lookups are module mocks and a signed-in request still ends with
// the real 302 to the gateway.
process.env.EXOMEM_CONTROL_PLANE_KEY ??= randomBytes(32).toString("base64url");

const APP = "https://app.example.test";
const SITE = "https://evermatter.example.test";
const GATEWAY = "https://cloud.example.test";
const ENV = { EXOMEM_PUBLIC_BASE_URL: APP };
// The product site set but sign-in served on the base host: the buggy pair.
const SITE_ENV = {
  EXOMEM_PUBLIC_BASE_URL: APP,
  EXOMEM_SITE_ORIGIN: SITE,
  EXOMEM_CLOUD_MCP_URL: `${GATEWAY}/mcp/v1`,
  EXOMEM_CLOUD_MCP_PATH: "/mcp/v1",
};
const ROUTE = "/api/exomem/cloud/download";

let handleCloudMediaDownloadRequest: (
  request: Request,
  dependencies?: import("../cloud-media-download").CloudMediaDownloadDependencies
) => Promise<Response>;

before(async () => {
  // A request carrying the session cookie resolves; without one the caller is signed out.
  mock.module("../sessions", {
    namedExports: {
      resolveExomemSession: async (request: Request) => {
        if (!request.headers.get("cookie")?.includes("exomem_session=")) {
          throw exomemErrors.sessionInvalid();
        }
        return {
          id: "session-1",
          userId: "user-1",
          tenantId: "tenant-1",
          csrfDigest: Buffer.alloc(32),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
      },
    },
  });
  mock.module("../rate-limit", {
    namedExports: {
      EXOMEM_RATE_LIMITS: {
        ownerMediaTicketTenant: {
          scope: "test-owner-media-ticket",
          limit: 60,
          windowSeconds: 60,
        },
      },
      takeExomemRateLimit: async () => true,
    },
  });
  mock.module("../cloud-home-mcp", {
    namedExports: {
      servingCell: async () => ({ state: "serving", cellId: "c".repeat(16) }),
      openHomeLoginForTicket: async () => ({
        grantId: "11111111-1111-4111-8111-111111111111",
        familyId: "22222222-2222-4222-8222-222222222222",
      }),
    },
  });
  ({ handleCloudMediaDownloadRequest } = await import("../cloud-media-download"));
});

function on(
  host: string,
  query: string,
  headers: Record<string, string> = {},
  env: Record<string, string | undefined> = ENV
) {
  return handleCloudMediaDownloadRequest(
    new Request(`${host}${ROUTE}?${query}`, {
      headers: { host: new URL(host).host, ...headers },
    }),
    { env }
  );
}

describe("media download where sign-in serves", () => {
  it("answers 307 to the sign-in host on any other host, with the path and query intact", async () => {
    // A vault path can carry +, %, & and #: the encoded query passes through byte for byte.
    const query = "path=a%2Bb%25c%26d%23e&plus=a+b";
    const response = await on("https://old.example.test", query);
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), `${APP}${ROUTE}?${query}`);
  });

  it("moves to the sign-in host while the product site serves on its own", async () => {
    // The product site holds no session cookie: the move ignores it.
    const response = await on(
      "https://old.example.test",
      "path=a",
      {},
      { EXOMEM_PUBLIC_BASE_URL: APP, EXOMEM_SITE_ORIGIN: SITE }
    );
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), `${APP}${ROUTE}?path=a`);
  });

  it("ends on the sign-in host, signed in or out, while the product site serves on its own", async () => {
    // A link naming the product site hops once to where sign-in and the cookie live.
    const moved = await on(SITE, "path=a", {}, SITE_ENV);
    assert.equal(moved.status, 307);
    assert.equal(moved.headers.get("location"), `${APP}${ROUTE}?path=a`);

    // Signed in, the request on that host is answered there — no bounce back to the
    // site, which is what looped a signed-in click while the move named the site.
    const signedIn = await on(
      APP,
      "path=a",
      { "sec-fetch-site": "same-origin", cookie: "exomem_session=token" },
      SITE_ENV
    );
    assert.equal(signedIn.status, 302);
    assert.ok(signedIn.headers.get("location")?.startsWith(`${GATEWAY}/download?`));

    // Signed out, a navigation lands on sign-in on the same host.
    const signedOut = await on(
      APP,
      "path=a",
      {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
      SITE_ENV
    );
    assert.equal(signedOut.status, 302);
    assert.equal(signedOut.headers.get("location"), `${APP}/exomem/sign-in`);
  });

  it("sends a signed-out navigation to sign-in on the sign-in host", async () => {
    const response = await on(APP, "path=a", {
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), `${APP}/exomem/sign-in`);
  });

  it("keeps the JSON 401 for a signed-out request that is not a navigation", async () => {
    const response = await on(APP, "path=a", { "sec-fetch-site": "same-origin" });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("location"), null);
  });
});
