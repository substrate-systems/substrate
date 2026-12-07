import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleCloudMediaDownloadRequest } from "../cloud-media-download";

// The download route's host and sign-in behaviour, before any session or database
// work: a stored link must land where the session cookie lives, which is where sign-in
// serves (the public base origin), never the product site's own while the two differ.
// The Postgres integration test covers the signed-in path; these run without a database.
const APP = "https://app.example.test";
const SITE = "https://evermatter.example.test";
const ENV = { EXOMEM_PUBLIC_BASE_URL: APP };
// The product site set but sign-in served on the base host.
const SITE_ENV = { EXOMEM_PUBLIC_BASE_URL: APP, EXOMEM_SITE_ORIGIN: SITE };
const ROUTE = "/api/exomem/cloud/download";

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

  it("keeps a move on the sign-in host when the path starts with two slashes", async () => {
    // "//other.example/x" resolved as a string against the base would name another host.
    const response = await handleCloudMediaDownloadRequest(
      new Request("https://old.example.test//evil.example/x?path=a", {
        headers: { host: "old.example.test" },
      }),
      { env: ENV }
    );
    assert.equal(response.status, 307);
    assert.equal(new URL(response.headers.get("location")!).origin, APP);
  });

  it("moves to the sign-in host while the product site serves on its own", async () => {
    // The product site holds no session cookie: the move ignores it.
    const response = await on("https://old.example.test", "path=a", {}, SITE_ENV);
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), `${APP}${ROUTE}?path=a`);
  });

  it("moves a product-site link to the sign-in host and signs a signed-out click in there", async () => {
    // A link naming the product site hops once to where sign-in and the cookie live.
    const moved = await on(SITE, "path=a", {}, SITE_ENV);
    assert.equal(moved.status, 307);
    assert.equal(moved.headers.get("location"), `${APP}${ROUTE}?path=a`);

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

  it("keeps the JSON 401 for a signed-out request that is not a navigation", async () => {
    const response = await on(APP, "path=a", { "sec-fetch-site": "same-origin" });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("location"), null);
  });
});
