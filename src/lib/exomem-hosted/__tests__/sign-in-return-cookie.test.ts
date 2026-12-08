import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clearSignInReturnCookieHeaders,
  pendingSignInReturn,
  SIGN_IN_RETURN_API_COOKIE,
  SIGN_IN_RETURN_PAGE_COOKIE,
  signInReturnCookieHeaders,
  signInReturnFromPageValue,
} from "../sign-in-return-cookie";
import { secondStepCompleted } from "../second-step-routes";
import { mintSessionMaterial } from "../sessions";

// The device cookie of a completion is minted under the control-plane key, as in access.test.ts.
process.env.EXOMEM_CONTROL_PLANE_KEY ??= Buffer.alloc(32, 7).toString("base64url");

// The sign-in return cookie: what a completion does with the return the browser carries.
// The detour that writes it and the bare redirect are covered in cloud-media-download.test.ts,
// the admission table in exomem's cloud-download-return.test.ts.
const DOWNLOAD = "/api/evermatter/cloud/download?path=Notes%2Fa.md";

function requestWithReturn(value: string | null, name = SIGN_IN_RETURN_API_COOKIE): Request {
  const headers: Record<string, string> = { host: "app.example.test" };
  if (value !== null) headers.cookie = `${name}=${encodeURIComponent(value)}`;
  return new Request("https://app.example.test/api/evermatter/access/passkey", { headers });
}

function cookieHeadersOf(response: { headers: Headers }): string[] {
  return response.headers.getSetCookie();
}

function expiredFor(name: string, headers: string[]): boolean {
  return headers.some((header) => header.startsWith(`${name}=`) && /Max-Age=0/.test(header));
}

describe("pendingSignInReturn", () => {
  it("an admitted cookie replaces only the default destination", () => {
    const pending = pendingSignInReturn(requestWithReturn(DOWNLOAD));
    assert.equal(pending.destination("/exomem/home"), DOWNLOAD);
  });

  it("a flow's own destination always wins over an admitted cookie", () => {
    const pending = pendingSignInReturn(requestWithReturn(DOWNLOAD));
    assert.equal(pending.destination("/exomem/authorize?client=x"), "/exomem/authorize?client=x");
    assert.equal(pending.destination("/exomem/setup"), "/exomem/setup");
  });

  it("a refused cookie value leaves the default destination", () => {
    for (const crafted of [
      "https://evil.example/api/evermatter/cloud/download?path=a",
      "/exomem/home",
      "//evil.example",
      "%%broken-encoding%%",
    ]) {
      const pending = pendingSignInReturn(requestWithReturn(crafted));
      assert.equal(pending.destination("/exomem/home"), "/exomem/home", crafted);
    }
  });

  it("no cookie is the default destination, the plain sign-in a later one sees", () => {
    const pending = pendingSignInReturn(requestWithReturn(null));
    assert.equal(pending.destination("/exomem/home"), "/exomem/home");
  });
});

describe("a completed sign-in", () => {
  async function complete(request: Request) {
    const session = { ...mintSessionMaterial(), sessionId: "session-id" };
    return secondStepCompleted(request, "request-id", {
      kind: "session",
      tenantId: "tenant-id",
      session,
      formNonce: null,
    });
  }

  it("with an admitted cookie returns the download and clears both cookies", async () => {
    const response = await complete(requestWithReturn(DOWNLOAD));
    const body = await response.json();
    assert.equal(body.destination, DOWNLOAD);
    const headers = cookieHeadersOf(response);
    assert.ok(expiredFor(SIGN_IN_RETURN_API_COOKIE, headers), "api cookie cleared");
    assert.ok(expiredFor(SIGN_IN_RETURN_PAGE_COOKIE, headers), "page cookie cleared");
  });

  it("with a refused cookie returns the default destination and still clears it", async () => {
    const response = await complete(requestWithReturn("https://evil.example/x"));
    const body = await response.json();
    assert.equal(body.destination, "/exomem/home");
    assert.ok(expiredFor(SIGN_IN_RETURN_API_COOKIE, cookieHeadersOf(response)));
  });

  it("with no cookie returns the default destination and writes no return cookie", async () => {
    const response = await complete(requestWithReturn(null));
    const body = await response.json();
    assert.equal(body.destination, "/exomem/home");
    const headers = cookieHeadersOf(response);
    assert.ok(!expiredFor(SIGN_IN_RETURN_API_COOKIE, headers));
    assert.ok(!headers.some((header) => header.startsWith(`${SIGN_IN_RETURN_API_COOKIE}=`)));
  });
});

describe("the cookie write and read", () => {
  it("round-trips a vault path's own characters through the encoding", () => {
    const tricky = "/api/evermatter/cloud/download?path=" + encodeURIComponent("a b;c,%d\ne");
    const [apiHeader] = signInReturnCookieHeaders(tricky).slice(1);
    const value = apiHeader.slice(apiHeader.indexOf("=") + 1, apiHeader.indexOf(";"));
    // Admission rebuilds the query through URLSearchParams, so the read-back is the
    // normalized spelling of the same path (a space as +), never a corrupted one.
    const readBack = signInReturnFromPageValue(value);
    assert.ok(readBack !== null);
    const params = new URLSearchParams(readBack!.slice(readBack!.indexOf("?") + 1));
    assert.equal(params.get("path"), "a b;c,%d\ne");
    assert.equal([...params.keys()].join(","), "path");
  });

  it("writes both cookies HttpOnly, SameSite=Lax, path-scoped, inside the sign-in window", () => {
    const [page, api] = signInReturnCookieHeaders(DOWNLOAD);
    assert.ok(page.startsWith(`${SIGN_IN_RETURN_PAGE_COOKIE}=`));
    assert.ok(api.startsWith(`${SIGN_IN_RETURN_API_COOKIE}=`));
    for (const header of [page, api]) {
      assert.match(header, /HttpOnly/);
      assert.match(header, /SameSite=Lax/);
      assert.match(header, /Max-Age=900/);
    }
    assert.match(page, /Path=\/exomem\/sign-in;/);
    assert.match(api, /Path=\/api;/);
  });

  it("clears both paths", () => {
    const [page, api] = clearSignInReturnCookieHeaders();
    assert.match(page, /Path=\/exomem\/sign-in;/);
    assert.match(api, /Path=\/api;/);
    for (const header of [page, api]) assert.match(header, /Max-Age=0/);
  });
});
