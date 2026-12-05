import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { displayNameClaimedByApp } from "../client-platforms";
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
  it("names the app by its scheme, never by the text after it that any app can write", () => {
    assert.equal(redirectHost("https://assistant.example/callback"), "assistant.example");
    // An app that registers this redirect owns `xclaude` and nothing at claude.ai.
    assert.equal(redirectHost("xclaude://claude.ai/callback"), "xclaude");
    assert.equal(redirectHost("cursor://anysphere.cursor-mcp/oauth/callback"), "cursor");
    assert.equal(redirectHost("com.example.agent:/oauth2redirect"), "com.example.agent");
  });

  it("shows an unnamed app's scheme as the app's own claim, and a web redirect's host as no claim", () => {
    const unnamed = { clientName: null, admissionMode: "generic", platform: null };
    const imitation = oauthClientDisplayName(unnamed, "xclaude://claude.ai/callback");
    assert.deepEqual(imitation, { displayName: "xclaude", displayNameSource: "redirect_scheme" });
    assert.equal(displayNameClaimedByApp(imitation.displayNameSource), true);
    const web = oauthClientDisplayName(unnamed, "https://assistant.example/callback");
    assert.deepEqual(web, { displayName: "assistant.example", displayNameSource: "redirect_host" });
    assert.equal(displayNameClaimedByApp(web.displayNameSource), false);
  });
});
