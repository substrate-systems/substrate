import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isFollowableAppRedirect, isFollowableSignInDestination } from "../oauth-redirect";

describe("the redirect a sign-in page may follow", () => {
  it("follows https, loopback http and a private-use scheme, and nothing else", () => {
    for (const destination of [
      "https://assistant.example/callback?code=1",
      "http://127.0.0.1:43123/callback?code=1",
      "http://localhost:8787/callback?code=1",
      "cursor://anysphere.cursor-mcp/oauth/callback?code=1",
    ]) {
      assert.equal(isFollowableAppRedirect(destination), true, destination);
    }
    for (const destination of [
      // Cleartext to a host that is not this computer.
      "http://assistant.example/callback",
      "http://127.0.0.1.evil.example/callback",
      "javascript:alert(1)",
      "data:text/html,x",
      "file:///etc/passwd",
      "not a url",
    ]) {
      assert.equal(isFollowableAppRedirect(destination), false, destination);
    }
  });

  it("lets a sign-in page follow paths that start with /exomem/ and app redirects, never a script or another site", () => {
    assert.equal(isFollowableSignInDestination("/exomem/home"), true);
    assert.equal(
      isFollowableSignInDestination("cursor://anysphere.cursor-mcp/oauth/callback?code=1"),
      true
    );
    for (const destination of [
      "javascript:alert(1)",
      "//evil.example/exomem/home",
      "/home/../../evil",
    ]) {
      assert.equal(isFollowableSignInDestination(destination), false, destination);
    }
  });
});
