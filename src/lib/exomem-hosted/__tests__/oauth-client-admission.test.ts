import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  normalizeOperatorOAuthClientRegistration,
  cimdRedirectsAdmissible,
  isCimdNetworkAddressAllowed,
  isSameHostHttpsRedirect,
  redirectUriApproved,
  oauthClientConfigSha256,
  operatorOAuthClientFingerprint,
  parseCimdDocument,
  sanitizeOAuthClientName,
  validateGenericClientRegistration,
} from "../oauth-client-admission";

function isInvalidRequest(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "INVALID_REQUEST";
}

describe("operator OAuth client admission", () => {
  it("keeps a pinned registration bounded and preserves exact redirect values", () => {
    assert.deepEqual(
      normalizeOperatorOAuthClientRegistration({
        admissionMode: "pinned",
        platform: "claude",
        artifactId: "018f2d91-7c42-7000-8000-000000000001",
        clientId: "desktop-client",
        redirectUris: ["https://app.example.test/callback"],
        ttlSeconds: 86_400,
      }),
      {
        admissionMode: "pinned",
        platform: "claude",
        artifactId: "018f2d91-7c42-7000-8000-000000000001",
        clientId: "desktop-client",
        redirectUris: ["https://app.example.test/callback"],
        ttlSeconds: 86_400,
      }
    );
  });

  it("requires CIMD client identifiers to be exact HTTPS URLs on an allowlisted host", () => {
    assert.throws(
      () =>
        normalizeOperatorOAuthClientRegistration(
          {
            admissionMode: "cimd",
            platform: "openai",
            artifactId: "018f2d91-7c42-7000-8000-000000000001",
            clientId: "https://untrusted.example.test/client.json",
            redirectUris: ["https://app.example.test/callback"],
          },
          { cimdHosts: ["trusted.example.test"] }
        ),
      isInvalidRequest
    );
    assert.equal(
      normalizeOperatorOAuthClientRegistration(
        {
          admissionMode: "cimd",
          platform: "openai",
          artifactId: "018f2d91-7c42-7000-8000-000000000001",
          clientId: "https://trusted.example.test/client.json",
          redirectUris: ["https://app.example.test/callback"],
        },
        { cimdHosts: ["trusted.example.test"] }
      ).clientId,
      "https://trusted.example.test/client.json"
    );
    assert.equal(isCimdNetworkAddressAllowed("fec0::1"), false);
    assert.equal(isCimdNetworkAddressAllowed("2001:0::1"), false);
    assert.equal(isCimdNetworkAddressAllowed("64:ff9b:1::1"), false);
    assert.equal(isCimdNetworkAddressAllowed("2001:4860:4860::8888"), true);
  });

  it("admits only public addresses for a CIMD host, covering every refused class", () => {
    // The lane admits CIMD from any host, so every DNS answer the fetch sees is
    // checked: one private answer refuses the whole fetch.
    const refused = [
      // IPv4: this-net, private, loopback, carrier-grade NAT, link-local,
      // benchmarking, documentation, multicast and reserved.
      "0.1.2.3",
      "10.0.0.1",
      "127.0.0.1",
      "100.64.0.1",
      "169.254.0.1",
      "172.16.0.1",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.0.1",
      "198.18.0.1",
      "198.19.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      // IPv6: unspecified, loopback, ULA, link-local and site-local, multicast,
      // IPv4-mapped IPv6, NAT64, 6to4, Teredo and the documentation range.
      "::",
      "::1",
      "fc00::1",
      "fd00::1",
      "fe80::1",
      "feb0::1",
      "fec0::1",
      "ff02::1",
      "::ffff:8.8.8.8",
      "64:ff9b::1",
      "64:ff9b:1::1",
      "2002::1",
      "2001:0000::1",
      "2001:0::1",
      "2001:db8::1",
    ];
    for (const address of refused) {
      assert.equal(isCimdNetworkAddressAllowed(address), false, address);
    }
    for (const address of ["8.8.8.8", "1.1.1.1", "2001:4860:4860::8888", "2606:4700:4700::1111"]) {
      assert.equal(isCimdNetworkAddressAllowed(address), true, address);
    }
  });

  it("rejects unsafe redirects and makes the client fingerprint non-reversible", () => {
    assert.throws(
      () =>
        normalizeOperatorOAuthClientRegistration({
          admissionMode: "pinned",
          platform: "claude",
          artifactId: "018f2d91-7c42-7000-8000-000000000001",
          clientId: "desktop-client",
          redirectUris: ["http://evil.example.test/callback"],
        }),
      isInvalidRequest
    );
    const fingerprint = operatorOAuthClientFingerprint("desktop-client", Buffer.alloc(32, 9));
    assert.match(fingerprint, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(fingerprint, /desktop-client/);
    assert.equal(
      oauthClientConfigSha256({
        platform: "claude",
        admissionMode: "pinned",
        clientId: "desktop-client",
        redirectUris: ["https://b.example.test/callback", "https://a.example.test/callback"],
      }),
      oauthClientConfigSha256({
        platform: "claude",
        admissionMode: "pinned",
        clientId: "desktop-client",
        redirectUris: ["https://a.example.test/callback", "https://b.example.test/callback"],
      })
    );
    assert.equal(
      oauthClientConfigSha256({
        platform: "claude",
        admissionMode: "cimd",
        clientId: "https://claude.example.com/oauth/client",
        redirectUris: [
          "https://claude.example.com/oauth/return",
          "https://claude.example.com/oauth/callback",
        ],
      }),
      "3c8bbd83906d29816f59d21b48a7e5a859379b124108b2abb1aa9a309ec3a339"
    );
  });

  it("admits a CIMD document that prefers private_key_jwt but also supports none", () => {
    // ChatGPT connector documents are exactly this shape. `token_endpoint_auth_method`
    // is the client's preference; our metadata advertises only `none`, so under RFC 8414
    // negotiation `none` is what it will actually use.
    const clientId = "https://chatgpt.example.test/oauth/AbCdEf/client.json";
    const raw = JSON.stringify({
      client_id: clientId,
      redirect_uris: ["https://chatgpt.example.test/connector/oauth/AbCdEf"],
      token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      jwks_uri: "https://chatgpt.example.test/oauth/jwks.json",
    });
    assert.deepEqual(parseCimdDocument(raw, clientId).document, {
      client_id: clientId,
      redirect_uris: ["https://chatgpt.example.test/connector/oauth/AbCdEf"],
      token_endpoint_auth_method: "none",
    });
  });

  it("still refuses a CIMD document that cannot authenticate as a public client", () => {
    // No `none` anywhere: this server has no client-credential verification path, so an
    // authorization for such a client could never complete a token exchange.
    const clientId = "https://chatgpt.example.test/oauth/AbCdEf/client.json";
    assert.throws(
      () =>
        parseCimdDocument(
          JSON.stringify({
            client_id: clientId,
            redirect_uris: ["https://chatgpt.example.test/connector/oauth/AbCdEf"],
            token_endpoint_auth_method: "private_key_jwt",
            token_endpoint_auth_methods_supported: ["private_key_jwt", "client_secret_basic"],
          }),
          clientId
        ),
      isInvalidRequest
    );
  });

  it("keeps rejecting a CIMD document whose client_id does not match the fetched URL", () => {
    const clientId = "https://chatgpt.example.test/oauth/AbCdEf/client.json";
    assert.throws(
      () =>
        parseCimdDocument(
          JSON.stringify({
            client_id: "https://chatgpt.example.test/oauth/Other/client.json",
            redirect_uris: ["https://chatgpt.example.test/connector/oauth/AbCdEf"],
            token_endpoint_auth_method: "none",
          }),
          clientId
        ),
      isInvalidRequest
    );
  });

  it("keeps rejecting a CIMD document with no usable redirect list", () => {
    const clientId = "https://chatgpt.example.test/oauth/AbCdEf/client.json";
    for (const redirectUris of [[], ["a", "a"], "not-a-list", [1]]) {
      assert.throws(
        () =>
          parseCimdDocument(
            JSON.stringify({
              client_id: clientId,
              redirect_uris: redirectUris,
              token_endpoint_auth_method: "none",
            }),
            clientId
          ),
        isInvalidRequest
      );
    }
  });

  it("anchors initial CIMD expiry to the database clock rather than app-clock skew", () => {
    const source = readFileSync("src/lib/exomem-hosted/operator-controls.ts", "utf8");
    assert.match(source, /CASE WHEN \$\{fetched !== null\} THEN now\(\) ELSE NULL END/);
    assert.match(
      source,
      /now\(\) \+ \(\$\{fetched \? registration\.ttlSeconds : 0\} \* interval '1 second'\)/
    );
    assert.doesNotMatch(source, /new Date\(Date\.now\(\) \+ registration\.ttlSeconds/);
  });

  it("admits a self-registering client's redirect only on its own host over https", () => {
    // Both connectors this path exists for, taken from the real documents.
    assert.equal(
      isSameHostHttpsRedirect("https://chatgpt.com/connector/oauth/6UNqc_HaufBZ", "chatgpt.com"),
      true
    );
    assert.equal(
      isSameHostHttpsRedirect("https://claude.ai/api/mcp/auth_callback", "claude.ai"),
      true
    );
    assert.equal(isSameHostHttpsRedirect("https://ChatGPT.com/cb", "chatgpt.com"), true);

    for (const [uri, host] of [
      // A different host is the whole risk: whoever can place a document on an
      // admitted host would otherwise name any delivery address for the code.
      ["https://evil.example/callback", "chatgpt.com"],
      ["https://chatgpt.com.evil.example/callback", "chatgpt.com"],
      ["https://sub.chatgpt.com/callback", "chatgpt.com"],
      // Cleartext, even on the right host.
      ["http://chatgpt.com/callback", "chatgpt.com"],
      // Loopback is fine for an operator-vouched client, never for a self-registered one.
      ["http://127.0.0.1:8976/callback", "chatgpt.com"],
      ["https://user:pw@chatgpt.com/callback", "chatgpt.com"],
      ["https://chatgpt.com/callback#fragment", "chatgpt.com"],
      ["not a url", "chatgpt.com"],
      ["", "chatgpt.com"],
    ] as const) {
      assert.equal(isSameHostHttpsRedirect(uri, host), false, `${uri} must be refused`);
    }
  });

  it("admits a CIMD document's loopback redirects, as a native client's (RFC 8252)", () => {
    // Claude Code's real document: two portless loopback callbacks.
    assert.equal(
      cimdRedirectsAdmissible(
        ["http://localhost/callback", "http://127.0.0.1/callback"],
        "claude.ai"
      ),
      true
    );
    // A web connector's document is unchanged: https on its own host.
    assert.equal(
      cimdRedirectsAdmissible(["https://claude.ai/api/mcp/auth_callback"], "claude.ai"),
      true
    );
    for (const uris of [
      // Cleartext to anything but loopback delivers the code across the network.
      ["http://claude.ai/callback"],
      ["http://evil.example/callback"],
      ["http://localhost/callback", "http://evil.example/callback"],
      // https off the document's own host stays refused.
      ["https://evil.example/callback"],
      ["http://user:pw@localhost/callback"],
      ["http://localhost/callback#fragment"],
      [],
    ]) {
      assert.equal(cimdRedirectsAdmissible(uris, "claude.ai"), false, `${uris} must be refused`);
    }
  });

  it("matches a portless loopback registration on any port, and nothing else looser", () => {
    const claudeCode = ["http://localhost/callback", "http://127.0.0.1/callback"];
    assert.equal(redirectUriApproved(claudeCode, "http://localhost:53712/callback"), true);
    assert.equal(redirectUriApproved(claudeCode, "http://127.0.0.1:1/callback"), true);
    assert.equal(redirectUriApproved(claudeCode, "http://localhost/callback"), true);
    for (const requested of [
      // Host, scheme, path and query are still matched exactly.
      "http://localhost:53712/other",
      "http://localhost:53712/callback?x=1",
      "https://localhost:53712/callback",
      "http://[::1]:53712/callback",
      "http://evil.example:53712/callback",
      "http://localhost:53712/callback#f",
      // Other spellings of the same address are not the registered string.
      "HTTP://localhost:53712/callback",
      "http://LOCALHOST:53712/callback",
      "http://%6Cocalhost:53712/callback",
      "http://localhost.:53712/callback",
      "http://127.1:53712/callback",
      "http://2130706433:53712/callback",
      "http://127.0.0.%31:53712/callback",
      "http://localhost:53712/./callback",
      "http://localhost:53712\\callback",
      "http://localhost:53712/call\tback",
      "http://localhost:53712/callback?",
    ]) {
      assert.equal(
        redirectUriApproved(claudeCode, requested),
        false,
        `${requested} must be refused`
      );
    }
    // A loopback redirect registered with a port keeps exact matching (#183).
    const pinned = ["http://127.0.0.1:47831/callback"];
    assert.equal(redirectUriApproved(pinned, "http://127.0.0.1:47831/callback"), true);
    assert.equal(redirectUriApproved(pinned, "http://127.0.0.1:47832/callback"), false);
    assert.equal(redirectUriApproved(pinned, "http://localhost:47831/callback"), false);
    // An IPv6 loopback registered portless matches any port too.
    assert.equal(
      redirectUriApproved(["http://[::1]/callback"], "http://[::1]:53712/callback"),
      true
    );
    // `:80` is a port too, even though `new URL` drops it as the default.
    assert.equal(
      redirectUriApproved(["http://localhost:80/callback"], "http://localhost:53712/callback"),
      false
    );
    // https redirects are matched exactly, port and all.
    const web = ["https://claude.ai/api/mcp/auth_callback"];
    assert.equal(redirectUriApproved(web, "https://claude.ai/api/mcp/auth_callback"), true);
    assert.equal(redirectUriApproved(web, "https://claude.ai:8443/api/mcp/auth_callback"), false);
  });
});

describe("generic MCP client registration", () => {
  const valid = {
    client_name: "Local agent",
    redirect_uris: ["http://127.0.0.1:43123/callback", "https://agent.example.test/oauth/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };

  it("registers a public client with https or loopback redirects", () => {
    assert.deepEqual(validateGenericClientRegistration(valid), {
      redirectUris: valid.redirect_uris,
      clientName: "Local agent",
    });
    // RFC 7591 lets the server substitute a method it supports, and this server
    // holds no secrets. A client that names no method, or asks for a secret the
    // way the MCP SDK's example client does, registers as public.
    for (const method of [undefined, "client_secret_post", "client_secret_basic"]) {
      assert.ok(
        validateGenericClientRegistration({ ...valid, token_endpoint_auth_method: method }),
        `${method ?? "no method"} must register as public`
      );
    }
  });

  it("refuses an unsafe redirect, a non-public client and a requested identifier", () => {
    for (const [reason, change] of [
      ["cleartext off loopback", { redirect_uris: ["http://agent.example.test/callback"] }],
      ["credentials", { redirect_uris: ["https://user:pass@agent.example.test/callback"] }],
      ["fragment", { redirect_uris: ["https://agent.example.test/callback#code"] }],
      // `new URL` would drop the newline and deliver to good.example.evil.example.
      ["hidden newline", { redirect_uris: ["https://good.example\n.evil.example/cb"] }],
      ["empty fragment", { redirect_uris: ["https://agent.example.test/callback#"] }],
      ["non-canonical spelling", { redirect_uris: ["https://AGENT.example.test/callback"] }],
      ["over-long", { redirect_uris: [`https://agent.example.test/${"a".repeat(1024)}`] }],
      ["private-use scheme with credentials", { redirect_uris: ["agent://user:pass@oauth/cb"] }],
      ["private-use scheme with a fragment", { redirect_uris: ["agent://oauth/callback#code"] }],
      ["no redirect", { redirect_uris: [] }],
      // A repeated entry is still refused after the dropping, as before it.
      [
        "repeated private-use redirect",
        { redirect_uris: ["agent://oauth/cb", "agent://oauth/cb"] },
      ],
      [
        "repeated redirect",
        { redirect_uris: ["https://a.example.test/cb", "https://a.example.test/cb"] },
      ],
      ["client-held key", { token_endpoint_auth_method: "private_key_jwt" }],
      ["implicit flow", { response_types: ["token"] }],
      ["client credentials", { grant_types: ["client_credentials"] }],
      ["refresh without code", { grant_types: ["refresh_token"] }],
      // Identifiers are server-assigned. Honouring a requested one is how a
      // registration would reach an operator's or a connector's existing client.
      ["requested client_id", { client_id: "https://chatgpt.com/oauth/abc/client.json" }],
      ["requested secret", { client_secret: "chosen" }],
    ] as const) {
      assert.equal(
        validateGenericClientRegistration({ ...valid, ...change }),
        null,
        `${reason} must be refused`
      );
    }
    assert.equal(validateGenericClientRegistration([valid]), null);
  });

  it("registers a private-use scheme redirect, and refuses a scheme that runs or reads content", () => {
    for (const redirect of [
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "com.example.agent:/oauth2redirect",
    ]) {
      assert.deepEqual(validateGenericClientRegistration({ ...valid, redirect_uris: [redirect] }), {
        redirectUris: [redirect],
        clientName: "Local agent",
      });
    }
    for (const redirect of [
      "javascript://example.test/%0Aalert(1)",
      "data://text/html,x",
      "file:///etc/passwd",
      "blob://example.test/id",
      "about://blank",
      "vbscript://example.test/x",
      "ftp://agent.example.test/cb",
      "wss://agent.example.test/cb",
      // Opaque forms open a script, mail or phone action rather than an app.
      "javascript:alert(1)",
      "data:text/html,x",
      "mailto:someone@example.test",
      "tel:+15555550100",
      // A single letter is a Windows drive letter.
      "c:/Windows/system32",
    ]) {
      assert.equal(
        validateGenericClientRegistration({ ...valid, redirect_uris: [redirect] }),
        null,
        `${redirect} must be refused`
      );
    }
  });

  it("registers the admissible subset of a redirect list that mixes in entries nobody can deliver to", () => {
    // Cursor's registration can name a callback it cannot deliver to next to its loopback one.
    assert.deepEqual(
      validateGenericClientRegistration({
        ...valid,
        redirect_uris: ["not a uri", "http://localhost:8787/callback", 42, "javascript:alert(1)"],
      })?.redirectUris,
      ["http://localhost:8787/callback"]
    );
    // Junk beside nothing admissible leaves nothing to register.
    assert.equal(
      validateGenericClientRegistration({
        ...valid,
        redirect_uris: ["not a uri", "javascript:alert(1)", "http://agent.example.test/cb"],
      }),
      null
    );
  });

  it("shows a declared client name as plain text, and stores none for a name nobody can read", () => {
    // A right-to-left override or a zero-width character makes a name render as
    // something other than the text it holds; each becomes a visible space.
    assert.equal(sanitizeOAuthClientName("Agent\u202Eedoc\u200B CLI\n\tv2"), "Agent edoc CLI v2");
    assert.equal(sanitizeOAuthClientName("x".repeat(200))?.length, 64);
    for (const [reason, name] of [
      ["zero-width and control", "\u200B \u0007"],
      ["Hangul filler", "\u3164\u3164"],
      ["Braille blank", "\u2800"],
      ["combining marks only", "\u0301\u0302\u0303"],
      ["not a string", 42],
    ] as const) {
      assert.equal(sanitizeOAuthClientName(name), null, `${reason} must store no name`);
    }
    assert.equal(
      validateGenericClientRegistration({ ...valid, client_name: "\u3164" })?.clientName,
      null
    );
  });

  it("keeps a CIMD document's declared name, and admits a document whose name is unusable", () => {
    const clientId = "https://chatgpt.example.test/oauth/AbCdEf/client.json";
    const document = {
      client_id: clientId,
      redirect_uris: ["https://chatgpt.example.test/connector/oauth/AbCdEf"],
      token_endpoint_auth_method: "none",
    };
    assert.equal(
      parseCimdDocument(JSON.stringify({ ...document, client_name: " ChatGPT\u202E " }), clientId)
        .clientName,
      "ChatGPT"
    );
    assert.equal(
      parseCimdDocument(JSON.stringify({ ...document, client_name: ["ChatGPT"] }), clientId)
        .clientName,
      null
    );
  });
});

// Where each assistant's documented sign-in lands, run through the real admission rules, so a
// later tightening that would lock one assistant out of Evermatter Cloud fails here. Only the
// redirect values come from each vendor's documentation; the rest of a registration is the
// ordinary public-client shape the rules above already admit.
describe("documented assistant redirects", () => {
  function register(redirectUris: string[]) {
    return validateGenericClientRegistration({
      client_name: "Assistant",
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  }

  it("registers Perplexity's connection callback", () => {
    const redirect = "https://www.perplexity.ai/rest/connections/oauth_callback";
    assert.deepEqual(register([redirect])?.redirectUris, [redirect]);
  });

  it("registers Cursor's local callback and its hosted agents callback together", () => {
    const redirects = [
      "http://localhost:8787/callback",
      "https://www.cursor.com/agents/mcp/oauth/callback",
    ];
    assert.deepEqual(register(redirects)?.redirectUris, redirects);
  });

  it("registers Cursor's custom-scheme callback", () => {
    const redirect = "cursor://anysphere.cursor-mcp/oauth/callback";
    assert.deepEqual(register([redirect])?.redirectUris, [redirect]);
  });

  it("registers a Gemini project's redirect on the Google redirect host", () => {
    // A project id is lower-case letters, digits and hyphens, so it is already canonical.
    const redirect = "https://oauth-redirect.googleusercontent.com/r/example-project-123456";
    assert.deepEqual(register([redirect])?.redirectUris, [redirect]);
  });

  it("admits VS Code's client metadata document and both of its redirects", () => {
    const clientId = "https://vscode.dev/oauth/client-metadata.json";
    const redirects = ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"];
    const fetched = parseCimdDocument(
      JSON.stringify({
        client_id: clientId,
        client_name: "Visual Studio Code",
        redirect_uris: redirects,
        token_endpoint_auth_method: "none",
      }),
      clientId
    );
    assert.deepEqual(fetched.document.redirect_uris, redirects);
    assert.equal(cimdRedirectsAdmissible(fetched.document.redirect_uris, "vscode.dev"), true);
  });
});
