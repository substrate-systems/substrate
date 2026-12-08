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
// A clicked link's fetch metadata: a top-level document navigation from elsewhere.
const NAVIGATION = {
  "sec-fetch-site": "cross-site",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
};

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

    // Signed out, a navigation lands on sign-in on the same host, and the sign-in
    // address carries the download path it returns to after signing in.
    const signedOut = await on(APP, "path=a", NAVIGATION, SITE_ENV);
    assert.equal(signedOut.status, 302);
    const signIn = new URL(signedOut.headers.get("location")!);
    assert.equal(`${signIn.origin}${signIn.pathname}`, `${APP}/exomem/sign-in`);
    assert.equal(signIn.searchParams.get("return"), `${ROUTE}?path=a`);
    assert.equal([...signIn.searchParams.keys()].join(","), "return");
  });

  it("carries each route spelling into its own return, and never the ticket or other parameters", async () => {
    // A hostile or noisy request query loses everything but `path` in the return.
    const alias = await on(APP, "path=a&ticket=bearer&next=https%3A%2F%2Fevil.example", NAVIGATION);
    assert.equal(alias.status, 302);
    assert.equal(
      new URL(alias.headers.get("location")!).searchParams.get("return"),
      `${ROUTE}?path=a`
    );

    const response = await handleCloudMediaDownloadRequest(
      new Request(`${APP}/api/evermatter/cloud/download?path=b`, {
        headers: { host: "app.example.test", ...NAVIGATION },
      }),
      { env: ENV }
    );
    assert.equal(response.status, 302);
    assert.equal(
      new URL(response.headers.get("location")!).searchParams.get("return"),
      "/api/evermatter/cloud/download?path=b"
    );
  });

  it("sends a signed-out navigation to plain sign-in when the download has no usable path", async () => {
    const response = await on(APP, "path=a&path=b", NAVIGATION);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), `${APP}/exomem/sign-in`);
  });

  it("keeps the JSON 401 for a signed-out request that is not a navigation", async () => {
    const response = await on(APP, "path=a", { "sec-fetch-site": "same-origin" });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("location"), null);
  });
});
