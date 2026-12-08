import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleCloudMediaDownloadRequest } from "../cloud-media-download";
import { SIGN_IN_RETURN_API_COOKIE } from "../sign-in-return-cookie";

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

/** The two sign-in return cookies of a detour response, keyed by their names. */
function returnCookies(response: Response): Map<string, string> {
  const found = new Map<string, string>();
  for (const header of response.headers.getSetCookie()) {
    const name = header.slice(0, header.indexOf("="));
    found.set(name, header);
  }
  return found;
}

/** The return a cookie carries: its value decoded back to the download path. */
function cookieReturn(header: string): string {
  return header.slice(header.indexOf("=") + 1, header.indexOf(";"));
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

  it("redirects a signed-out click to a bare sign-in and keeps the return in the cookies", async () => {
    // A link naming the product site hops once to where sign-in and the cookie live.
    const moved = await on(SITE, "path=a", {}, SITE_ENV);
    assert.equal(moved.status, 307);
    assert.equal(moved.headers.get("location"), `${APP}${ROUTE}?path=a`);

    // Signed out, a navigation lands on sign-in on the same host. The address is bare:
    // the vault path never enters it, because the page document — challenge script and
    // all — would carry whatever the address carries. The return lives in the cookies.
    const signedOut = await on(APP, "path=a", NAVIGATION, SITE_ENV);
    assert.equal(signedOut.status, 302);
    const signIn = new URL(signedOut.headers.get("location")!);
    assert.equal(`${signIn.origin}${signIn.pathname}`, `${APP}/exomem/sign-in`);
    assert.equal(signIn.search, "");
    assert.equal(signIn.toString().includes("path"), false);

    const cookies = returnCookies(signedOut);
    const header = cookies.get(SIGN_IN_RETURN_API_COOKIE);
    assert.ok(header, "the return cookie is set");
    assert.equal(cookieReturn(header!), `${ROUTE}?path=a`);
    assert.match(header!, /HttpOnly/);
    assert.match(header!, /SameSite=Lax/);
    assert.match(header!, /Max-Age=900/);
    assert.match(header!, /Path=\/api;/);
    assert.equal(cookies.size, 1, "one cookie only: the page never reads the return");
  });

  it("carries each route spelling into its own return, and never the ticket or other parameters", async () => {
    // A hostile or noisy request query loses everything but `path` in the return.
    const alias = await on(APP, "path=a&ticket=bearer&next=https%3A%2F%2Fevil.example", NAVIGATION);
    assert.equal(alias.status, 302);
    assert.equal(
      cookieReturn(returnCookies(alias).get(SIGN_IN_RETURN_API_COOKIE)!),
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
      cookieReturn(returnCookies(response).get(SIGN_IN_RETURN_API_COOKIE)!),
      "/api/evermatter/cloud/download?path=b"
    );
  });

  it("sends a signed-out navigation to plain sign-in and expires any older return when the download has no usable path", async () => {
    const response = await on(APP, "path=a&path=b", NAVIGATION);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), `${APP}/exomem/sign-in`);
    const cleared = response.headers
      .getSetCookie()
      .find((h) => h.startsWith("evermatter_sign_in_return_api="));
    assert.ok(
      cleared && /Max-Age=0/.test(cleared),
      "an older return never survives a detour that stores nothing"
    );
  });

  it("answers as for any refused return when the path's cookie would not fit the browser", async () => {
    // Non-ASCII bytes triple in the query encoding: this path's cookie pair would pass
    // the browser's 4096-byte budget, so the writer refuses it and the detour expires
    // the older return instead — the next sign-in goes Home, never a truncated path.
    const fat = "%25C3%25BC".repeat(500);
    const older = { ...NAVIGATION, cookie: "evermatter_sign_in_return_api=stale" };
    const response = await on(APP, `path=${fat}`, older);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), `${APP}/exomem/sign-in`);
    const expired = response.headers
      .getSetCookie()
      .find((h) => h.startsWith("evermatter_sign_in_return_api="));
    assert.ok(
      expired && /Max-Age=0/.test(expired),
      "the older return is expired, so the next sign-in goes Home"
    );
    // The fitting length still earns its cookie.
    const fitting = await on(APP, "path=" + "%25C3%25BC".repeat(50), NAVIGATION);
    assert.equal(returnCookies(fitting).size, 1, "a fitting return is still written");
    assert.ok(!/Max-Age=0/.test(returnCookies(fitting).get(SIGN_IN_RETURN_API_COOKIE)!));
  });

  it("keeps the JSON 401 for a signed-out request that is not a navigation", async () => {
    const response = await on(APP, "path=a", { "sec-fetch-site": "same-origin" });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("location"), null);
  });
});
