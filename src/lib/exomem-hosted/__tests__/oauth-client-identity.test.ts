import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { oauthClientContext, oauthClientDisplayName, redirectHost } from "../oauth-client-identity";

describe("oauthClientContext", () => {
  it("treats a client whose redirects all reach this machine as coding, over https as well as http", () => {
    // Admission accepts https loopback redirects; a desktop app registered that
    // way must not get conversation defaults.
    assert.equal(oauthClientContext(["https://localhost:43129/callback"]), "coding");
    assert.equal(oauthClientContext(["https://[::1]/callback", "http://127.0.0.1/callback"]), "coding");
  });

  it("treats a client with any redirect off this machine as conversation", () => {
    assert.equal(
      oauthClientContext(["http://127.0.0.1/callback", "https://agent.example.test/callback"]),
      "conversation"
    );
  });
});

describe("a client with a private-use scheme redirect", () => {
  it("names the app by its host, or by its scheme when the redirect has no host", () => {
    assert.equal(redirectHost("https://assistant.example/callback"), "assistant.example");
    assert.equal(
      redirectHost("cursor://anysphere.cursor-mcp/oauth/callback"),
      "anysphere.cursor-mcp"
    );
    assert.equal(redirectHost("com.example.agent:/oauth2redirect"), "com.example.agent");
    // An unnamed client still gives the consent page something to ask the owner about.
    assert.equal(
      oauthClientDisplayName(
        { clientName: null, admissionMode: "generic", platform: null },
        "com.example.agent:/oauth2redirect"
      ).displayName,
      "com.example.agent"
    );
  });
});
