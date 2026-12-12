import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import {
  mintAccessRecoveryReceipt,
  readAccessRecoveryReceipt,
} from "@/lib/exomem-hosted/access-recovery";
import {
  magicLinkChallengeFromRequest,
  mintMagicLinkChallenge,
} from "@/lib/exomem-hosted/sessions";
import {
  knownSignInDevice,
  mintSignInDeviceCookie,
  signInDeviceCookieFromRequest,
} from "@/lib/exomem-hosted/sign-in-device";
import { POST } from "../route";

process.env.EXOMEM_CONTROL_PLANE_KEY ??= randomBytes(32).toString("base64url");

const ORIGIN = "https://evermatter.test";
const TENANT = "22222222-2222-4222-8222-222222222222";
const DAY = 24 * 60 * 60;

/** A browser's cookie jar: each cookie is keyed by name and path, as a browser keeps it. */
type Jar = Map<string, { name: string; value: string; path: string; maxAge: number | null }>;

function jarWith(...cookies: Array<[name: string, value: string, path: string]>): Jar {
  return new Map(
    cookies.map(([name, value, path]) => [`${name} ${path}`, { name, value, path, maxAge: null }])
  );
}

/** The cookies a browser sends to `url`: only those whose path is the URL's path or above it. */
function cookieHeader(jar: Jar, url: string): string {
  const path = new URL(url).pathname;
  return [...jar.values()]
    .filter((cookie) => path === cookie.path || path.startsWith(`${cookie.path}/`))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

/** Applies a response's Set-Cookie headers as a browser does; Max-Age=0 deletes the cookie. */
function store(jar: Jar, response: Response): void {
  for (const header of response.headers.getSetCookie()) {
    const [pair, ...attributes] = header.split(";").map((part) => part.trim());
    const separator = pair!.indexOf("=");
    const name = pair!.slice(0, separator);
    const value = pair!.slice(separator + 1);
    const attribute = (key: string) =>
      attributes.find((part) => part.toLowerCase().startsWith(`${key}=`))?.split("=")[1];
    const path = attribute("path") ?? "/";
    const maxAge = attribute("max-age") === undefined ? null : Number(attribute("max-age"));
    if (maxAge !== null && maxAge <= 0) jar.delete(`${name} ${path}`);
    else jar.set(`${name} ${path}`, { name, value, path, maxAge });
  }
}

function browserRequest(jar: Jar, path: string, origin = ORIGIN): Request {
  const url = `${ORIGIN}${path}`;
  return new Request(url, {
    method: "POST",
    headers: {
      origin,
      host: new URL(ORIGIN).host,
      "content-type": "application/json",
      cookie: cookieHeader(jar, url),
    },
    body: "{}",
  });
}

const MOVE = "/api/exomem/access/magic-link/cookies";
const START = "/api/evermatter/access/start";
const CODE = "/api/evermatter/access/magic-link/code";

describe("moving sign-in cookies from their paths under the former prefix", () => {
  // The start and code routes count a known device against its own budget only when its cookie
  // reaches them; a stranger who knows the address could otherwise drain the owner's budget.
  it("keeps a device known at the current start path after the move", async () => {
    const device = mintSignInDeviceCookie(TENANT);
    const jar = jarWith(["exomem_sign_in_device", device, "/api/exomem/access"]);

    store(jar, await POST(browserRequest(jar, MOVE)));

    const start = browserRequest(jar, START);
    assert.equal(signInDeviceCookieFromRequest(start), device);
    assert.ok(knownSignInDevice(signInDeviceCookieFromRequest(start), TENANT));
  });

  // Why the move exists: the browser never sends the former cookie to a current path.
  it("leaves the device unknown at the current start path without the move", () => {
    const jar = jarWith([
      "exomem_sign_in_device",
      mintSignInDeviceCookie(TENANT),
      "/api/exomem/access",
    ]);

    const start = browserRequest(jar, START);
    assert.equal(knownSignInDevice(signInDeviceCookieFromRequest(start), TENANT), null);
  });

  it("expires the former cookie and keeps the device cookie's remaining lifetime", async () => {
    const device = mintSignInDeviceCookie(TENANT, { now: new Date(Date.now() - 100 * DAY * 1000) });
    const jar = jarWith(
      ["exomem_sign_in_device", device, "/api/exomem/access"],
      // A page loaded before the rename sets the current name at the former path.
      ["evermatter_sign_in_device", device, "/api/exomem/access"]
    );

    store(jar, await POST(browserRequest(jar, MOVE)));

    assert.deepEqual(
      [...jar.values()].map(({ name, path }) => [name, path]),
      [["evermatter_sign_in_device", "/api/evermatter/access"]]
    );
    const left = jar.get("evermatter_sign_in_device /api/evermatter/access")!.maxAge!;
    assert.ok(Math.abs(left - 300 * DAY) <= 2, `${left} seconds left`);
  });

  it("lets a sign-in started before the move finish at the current code path", async () => {
    const challenge = mintMagicLinkChallenge();
    const recovery = mintAccessRecoveryReceipt({
      email: "owner@example.com",
      timeZone: null,
      emailScheme: null,
      challengeDigest: challenge.challengeDigest,
      prior: null,
    });
    const jar = jarWith(
      ["exomem_access_recovery", recovery.token, "/api/exomem/access"],
      ["exomem_magic_challenge", challenge.challengeToken, "/api/exomem/access/magic-link"]
    );

    store(jar, await POST(browserRequest(jar, MOVE)));

    const code = browserRequest(jar, CODE);
    assert.equal(magicLinkChallengeFromRequest(code), challenge.challengeToken);
    assert.equal(readAccessRecoveryReceipt(code)?.browserKey, recovery.receipt.browserKey);
    assert.ok(
      jar.get("evermatter_access_recovery /api/evermatter/access")!.maxAge! <= recovery.ttl
    );
  });

  it("answers 204 and sets nothing when the browser holds no former cookie", async () => {
    const jar = jarWith(["evermatter_session", "session", "/"]);

    const response = await POST(browserRequest(jar, MOVE));

    assert.equal(response.status, 204);
    assert.deepEqual(response.headers.getSetCookie(), []);
  });

  it("moves nothing for another site", async () => {
    const jar = jarWith([
      "exomem_sign_in_device",
      mintSignInDeviceCookie(TENANT),
      "/api/exomem/access",
    ]);

    const response = await POST(browserRequest(jar, MOVE, "https://other.example"));

    assert.equal(response.status, 403);
    assert.deepEqual(response.headers.getSetCookie(), []);
  });
});
