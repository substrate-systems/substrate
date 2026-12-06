import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NextResponse } from "next/server";
import {
  applyMagicLinkChallengeCookie,
  applySessionCookies,
  clearSessionCookies,
  magicLinkChallengeFromRequest,
  mintMagicLinkChallenge,
  mintSessionMaterial,
  validatePublicAccessRequest,
  resolveExomemSession,
  rotateResolvedSession,
  validateMutationRequest,
} from "../sessions";
import { digestSecret } from "../security";
import { CSRF_COOKIE, MAGIC_CHALLENGE_COOKIE, SESSION_COOKIE } from "../renamed-cookies";

const EXOMEM_SESSION_COOKIE = SESSION_COOKIE.name;
const EXOMEM_CSRF_COOKIE = CSRF_COOKIE.name;

describe("Exomem product sessions", () => {
  it("caps rotated reviewer material at the resolved session expiry", async () => {
    const material = await rotateResolvedSession(
      {
        id: "reviewer",
        userId: "user",
        tenantId: "tenant",
        csrfDigest: Buffer.alloc(32),
        expiresAt: "2026-10-01T00:00:00.000Z",
        reviewerCredentialId: "credential",
        reviewerCredentialKind: "cloud_provider_review",
      },
      { now: new Date("2026-09-30T00:00:00Z"), rotate: async () => ({ sessionId: "replacement" }) }
    );
    assert.equal(material.expiresAt.toISOString(), "2026-10-01T00:00:00.000Z");
  });
  it("requires same-origin JSON before any access token can set cookies", () => {
    assert.doesNotThrow(() =>
      validatePublicAccessRequest(
        new Request("https://substratesystems.io/api/exomem/access/redeem", {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=utf-8",
            host: "substratesystems.io",
            origin: "https://substratesystems.io",
          },
        })
      )
    );
    const invalidHeaders: HeadersInit[] = [
      {
        "content-type": "text/plain",
        host: "substratesystems.io",
        origin: "https://substratesystems.io",
      },
      {
        "content-type": "application/json",
        host: "substratesystems.io",
        origin: "https://attacker.example",
      },
      { "content-type": "application/json", host: "substratesystems.io" },
    ];
    for (const headers of invalidHeaders) {
      assert.throws(
        () =>
          validatePublicAccessRequest(
            new Request("https://substratesystems.io/api/exomem/access/redeem", {
              method: "POST",
              headers,
            })
          ),
        (error: unknown) =>
          error instanceof Error && "code" in error && error.code === "CSRF_REJECTED"
      );
    }
  });

  it("mints separate session and CSRF material", () => {
    const material = mintSessionMaterial({
      now: new Date("2026-07-12T12:00:00.000Z"),
      randomBytes: (size) => Buffer.alloc(size, 0x33),
    });
    assert.equal(Buffer.from(material.sessionToken, "base64url").length, 32);
    assert.equal(Buffer.from(material.csrfToken, "base64url").length, 32);
    assert.equal(material.sessionDigest.length, 32);
    assert.equal(material.csrfDigest.length, 32);
  });

  it("does not authorize an Endstate cookie as an Exomem session", async () => {
    const request = new Request("https://substratesystems.io/api/exomem/access/logout", {
      headers: { cookie: "endstate_account_session=endstate-only" },
    });
    await assert.rejects(
      () =>
        resolveExomemSession(request, {
          findSession: async () => {
            throw new Error("database should not be queried");
          },
        }),
      (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "EXOMEM_SESSION_INVALID"
    );
  });

  it("never returns the raw Exomem cookie from session resolution", async () => {
    const sessionToken = Buffer.alloc(32, 0x52).toString("base64url");
    const request = new Request("https://substratesystems.io/exomem/home", {
      headers: { cookie: `${EXOMEM_SESSION_COOKIE}=${sessionToken}` },
    });
    const resolved = await resolveExomemSession(request, {
      findSession: async () => ({
        id: "session-1",
        userId: "user-1",
        tenantId: "tenant-1",
        csrfDigest: Buffer.alloc(32),
        expiresAt: "2026-07-14T00:00:00.000Z",
      }),
    });
    assert.equal("sessionToken" in resolved, false);
    assert.equal(JSON.stringify(resolved).includes(sessionToken), false);
  });

  it("rotates by revoking the old row and storing only new digests", async () => {
    let stored:
      | {
          sessionId: string;
          sessionDigest: Buffer;
          csrfDigest: Buffer;
          expiresAt: Date;
        }
      | undefined;
    const material = await rotateResolvedSession(
      {
        id: "session-old",
        userId: "user-1",
        tenantId: "tenant-1",
        csrfDigest: Buffer.alloc(32),
        expiresAt: "2026-07-13T00:00:00.000Z",
      },
      {
        now: new Date("2026-07-12T12:00:00.000Z"),
        randomBytes: (size) => Buffer.alloc(size, 0x62),
        rotate: async (input) => {
          stored = input;
          return { sessionId: "session-new" };
        },
      }
    );
    assert.equal(stored?.sessionId, "session-old");
    assert.deepEqual(stored?.sessionDigest, digestSecret(material.sessionToken));
    assert.deepEqual(stored?.csrfDigest, digestSecret(material.csrfToken));
    assert.equal(JSON.stringify(stored).includes(material.sessionToken), false);
    assert.equal(JSON.stringify(stored).includes(material.csrfToken), false);
  });

  it("requires same Origin/Host and matching cookie/header/session CSRF", () => {
    const csrfToken = Buffer.alloc(32, 0x41).toString("base64url");
    const request = new Request("https://substratesystems.io/api/exomem/access/logout", {
      method: "POST",
      headers: {
        host: "substratesystems.io",
        origin: "https://substratesystems.io",
        cookie: `${EXOMEM_SESSION_COOKIE}=session; ${EXOMEM_CSRF_COOKIE}=${csrfToken}`,
        "x-evermatter-csrf": csrfToken,
      },
    });
    assert.doesNotThrow(() =>
      validateMutationRequest(request, {
        csrfDigest: digestSecret(csrfToken),
      })
    );

    const crossSite = new Request(request.url, {
      method: "POST",
      headers: {
        host: "substratesystems.io",
        origin: "https://attacker.example",
        cookie: `${EXOMEM_CSRF_COOKIE}=${csrfToken}`,
        "x-evermatter-csrf": csrfToken,
      },
    });
    assert.throws(
      () =>
        validateMutationRequest(crossSite, {
          csrfDigest: Buffer.alloc(32),
        }),
      (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "CSRF_REJECTED"
    );
  });
});

// A browser signed in before the rename holds only the former cookie names; one that signed in
// since holds only the new names; a browser can hold both while an old response is in flight.
describe("cookies renamed to Evermatter", () => {
  const legacyToken = Buffer.alloc(32, 0x4c).toString("base64url");
  const newToken = Buffer.alloc(32, 0x4e).toString("base64url");
  const sessionRow = {
    id: "session-1",
    userId: "user-1",
    tenantId: "tenant-1",
    csrfDigest: Buffer.alloc(32),
    expiresAt: "2026-07-14T00:00:00.000Z",
  };

  async function sessionDigestRead(cookie: string): Promise<Buffer | null> {
    let looked: Buffer | null = null;
    await resolveExomemSession(
      new Request("https://evermatter.example/home", { headers: { cookie } }),
      {
        findSession: async (digest) => {
          looked = digest;
          return sessionRow;
        },
      }
    );
    return looked;
  }

  it("resolves the session from the former cookie, the new cookie, and the new one when both are sent", async () => {
    assert.deepEqual(
      await sessionDigestRead(`exomem_session=${legacyToken}`),
      digestSecret(legacyToken)
    );
    assert.deepEqual(
      await sessionDigestRead(`evermatter_session=${newToken}`),
      digestSecret(newToken)
    );
    assert.deepEqual(
      await sessionDigestRead(`exomem_session=${legacyToken}; evermatter_session=${newToken}`),
      digestSecret(newToken)
    );
  });

  function mutation(cookie: string, headers: Record<string, string>): Request {
    return new Request("https://evermatter.example/api/evermatter/account/preferences", {
      method: "PUT",
      headers: {
        host: "evermatter.example",
        origin: "https://evermatter.example",
        cookie,
        ...headers,
      },
    });
  }
  const rejected = (error: unknown) =>
    error instanceof Error && "code" in error && error.code === "CSRF_REJECTED";

  it("accepts the double submit from a page loaded before the rename, which sends the former names", () => {
    assert.doesNotThrow(() =>
      validateMutationRequest(
        mutation(`exomem_session=s; exomem_csrf=${legacyToken}`, {
          "x-exomem-csrf": legacyToken,
        }),
        { csrfDigest: digestSecret(legacyToken) }
      )
    );
  });

  it("accepts the double submit under the new names, and the new header over a former cookie", () => {
    assert.doesNotThrow(() =>
      validateMutationRequest(
        mutation(`evermatter_session=s; evermatter_csrf=${newToken}`, {
          "x-evermatter-csrf": newToken,
        }),
        { csrfDigest: digestSecret(newToken) }
      )
    );
    assert.doesNotThrow(() =>
      validateMutationRequest(
        mutation(`exomem_session=s; exomem_csrf=${legacyToken}`, {
          "x-evermatter-csrf": legacyToken,
        }),
        { csrfDigest: digestSecret(legacyToken) }
      )
    );
  });

  it("with both cookies, compares the header with the new cookie only", () => {
    const both = `exomem_csrf=${legacyToken}; evermatter_csrf=${newToken}`;
    assert.doesNotThrow(() =>
      validateMutationRequest(mutation(both, { "x-evermatter-csrf": newToken }), {
        csrfDigest: digestSecret(newToken),
      })
    );
    // The former cookie matches this header and the session, but it is not the cookie read.
    assert.throws(
      () =>
        validateMutationRequest(mutation(both, { "x-exomem-csrf": legacyToken }), {
          csrfDigest: digestSecret(legacyToken),
        }),
      rejected
    );
    assert.throws(
      () =>
        validateMutationRequest(mutation(both, { "x-evermatter-csrf": legacyToken }), {
          csrfDigest: digestSecret(legacyToken),
        }),
      rejected
    );
  });

  it("writes the session under the new names and expires the former ones the browser holds", async () => {
    const material = {
      sessionToken: newToken,
      csrfToken: legacyToken,
      expiresAt: new Date(Date.now() + 60_000),
    };
    const url = "https://evermatter.example/api/evermatter/access/magic-link/code";
    const response = NextResponse.json({});
    await applySessionCookies(
      response,
      material,
      new Request(url, { headers: { cookie: "exomem_session=old; exomem_csrf=old" } })
    );
    assert.equal(response.cookies.get("evermatter_session")?.value, newToken);
    assert.equal(response.cookies.get("evermatter_csrf")?.value, legacyToken);
    assert.equal(response.cookies.get("exomem_session")?.maxAge, 0);
    assert.equal(response.cookies.get("exomem_csrf")?.maxAge, 0);

    // A browser that never held them gets no Set-Cookie under the former names.
    const fresh = NextResponse.json({});
    await applySessionCookies(fresh, material, new Request(url));
    assert.equal(fresh.cookies.get("exomem_session"), undefined);
    assert.equal(fresh.cookies.get("exomem_csrf"), undefined);

    const cleared = NextResponse.json({});
    clearSessionCookies(cleared);
    for (const name of ["evermatter_session", "evermatter_csrf", "exomem_session", "exomem_csrf"])
      assert.equal(cleared.cookies.get(name)?.maxAge, 0, name);
  });

  it("scopes the sign-in challenge to the API prefix the request came in on", () => {
    const material = mintMagicLinkChallenge();
    for (const prefix of ["/api/evermatter", "/api/exomem"]) {
      const response = NextResponse.json({});
      applyMagicLinkChallengeCookie(
        response,
        material,
        new Request(`https://evermatter.example${prefix}/access/start`)
      );
      const written = response.cookies.get(MAGIC_CHALLENGE_COOKIE.name);
      assert.equal(written?.value, material.challengeToken);
      assert.equal(written?.path, `${prefix}/access/magic-link`);
      const former = response.cookies.get(MAGIC_CHALLENGE_COOKIE.legacy);
      assert.equal(former?.maxAge, 0);
      assert.equal(former?.path, "/api/exomem/access/magic-link");
    }
    const read = (cookie: string) =>
      magicLinkChallengeFromRequest(
        new Request("https://evermatter.example/", { headers: { cookie } })
      );
    assert.equal(read(`exomem_magic_challenge=old`), "old");
    assert.equal(read(`exomem_magic_challenge=old; evermatter_magic_challenge=new`), "new");
  });
});
