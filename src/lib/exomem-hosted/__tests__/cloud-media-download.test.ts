import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleCloudMediaDownloadRequest } from "../cloud-media-download";

// The download route's host and sign-in behaviour, before any session or database
// work: a stored link must land where the session cookie lives. The Postgres
// integration test covers the signed-in path; these run without a database.
const APP = "https://app.example.test";
const ENV = { EXOMEM_PUBLIC_BASE_URL: APP };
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

describe("media download on the app origin", () => {
  it("answers 307 to the app origin on any other host, with the path and query intact", async () => {
    // A vault path can carry +, %, & and #: the encoded query passes through byte for byte.
    const query = "path=a%2Bb%25c%26d%23e&plus=a+b";
    const response = await on("https://old.example.test", query);
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), `${APP}${ROUTE}?${query}`);
  });

  it("names the product site's origin for the move while it serves", async () => {
    const response = await on(
      "https://old.example.test",
      "path=a",
      {},
      {
        EXOMEM_PUBLIC_BASE_URL: APP,
        EXOMEM_SITE_ORIGIN: "https://evermatter.example.test",
      }
    );
    assert.equal(response.status, 307);
    assert.equal(
      response.headers.get("location"),
      `https://evermatter.example.test${ROUTE}?path=a`
    );
  });

  it("sends a signed-out navigation to sign-in on the app origin", async () => {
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
