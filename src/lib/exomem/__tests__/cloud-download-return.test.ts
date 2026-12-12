import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cloudDownloadReturnPath } from "../cloud-download-return";

// The one place a sign-in may send the browser after signing in: the Cloud download
// route it came from, carrying only `path`. Everything else is refused, so a `return`
// in a link can never become an open redirect or carry a ticket.
describe("cloudDownloadReturnPath", () => {
  it("admits the download route under both spellings, and rebuilds it with only path", () => {
    assert.equal(
      cloudDownloadReturnPath("/api/evermatter/cloud/download?path=Notes%2Fa.md"),
      "/api/evermatter/cloud/download?path=Notes%2Fa.md"
    );
    assert.equal(
      cloudDownloadReturnPath("/api/exomem/cloud/download?path=a"),
      "/api/exomem/cloud/download?path=a"
    );
    // A ticket — or any other parameter — never survives into the admitted path.
    assert.equal(
      cloudDownloadReturnPath(
        "/api/evermatter/cloud/download?path=a&ticket=bearer&next=https%3A%2F%2Fevil.example"
      ),
      "/api/evermatter/cloud/download?path=a"
    );
  });

  it("admits what the URL parser resolves to the route, including dot segments", () => {
    assert.equal(
      cloudDownloadReturnPath("/api/evermatter/cloud/download/../download?path=a"),
      "/api/evermatter/cloud/download?path=a"
    );
  });

  for (const [name, value] of [
    [
      "a protocol-relative address on another host",
      "//evil.example/api/evermatter/cloud/download?path=a",
    ],
    [
      "a protocol-relative address on any host",
      "//app.example.test/api/evermatter/cloud/download?path=a",
    ],
    [
      "an absolute URL on another origin",
      "https://evil.example/api/evermatter/cloud/download?path=a",
    ],
    ["the route on another scheme", "http://app.example.test/api/evermatter/cloud/download?path=a"],
    [
      "a backslash that resolves off-origin",
      "/\\evil.example/api/evermatter/cloud/download?path=a",
    ],
    ["backslashes in the route", "/api\\evermatter\\cloud\\download?path=a"],
    ["a tab the parser would strip", "/api/evermatter/cloud/down\tload?path=a"],
    ["a newline the parser would strip", "/api/evermatter/cloud/download?path=a\n"],
    ["a carriage return the parser would strip", "/api/evermatter/cloud/download\r?path=a"],
    ["a leading tab", "\t/api/evermatter/cloud/download?path=a"],
    ["a javascript scheme", "javascript:alert(1)"],
    ["a data scheme", "data:text/html,x"],
    ["another app page", "/exomem/home"],
    ["another api route", "/api/evermatter/access/session?path=a"],
    ["the route name with different case", "/API/evermatter/cloud/download?path=a"],
    ["encoded slashes in the route", "/api/evermatter%2Fcloud%2Fdownload?path=a"],
    ["a trailing slash on the route", "/api/evermatter/cloud/download/?path=a"],
    ["no path parameter", "/api/evermatter/cloud/download"],
    ["an empty path", "/api/evermatter/cloud/download?path="],
    ["two path parameters", "/api/evermatter/cloud/download?path=a&path=b"],
    ["a path over the route's bound", `/api/evermatter/cloud/download?path=${"a".repeat(4097)}`],
    ["a bare relative string", "api/evermatter/cloud/download?path=a"],
    ["leading whitespace", " /api/evermatter/cloud/download?path=a"],
    ["an empty string", ""],
    ["not a URL at all", "}{"],
  ] as const) {
    it(`refuses ${name}`, () => {
      assert.equal(cloudDownloadReturnPath(value), null);
    });
  }

  it("refuses absent input", () => {
    assert.equal(cloudDownloadReturnPath(null), null);
    assert.equal(cloudDownloadReturnPath(undefined), null);
  });
});
