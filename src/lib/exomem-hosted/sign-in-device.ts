import { createHmac, randomBytes as nodeRandomBytes } from "node:crypto";
import type { NextResponse } from "next/server";
import {
  constantTimeSecretEqual,
  controlPlaneKeyFromEnv,
  type RandomBytesSource,
} from "./security";
import { cookieValue } from "./sessions";

/**
 * The browser a person signed in from before, for the sign-in code failure budgets (OWASP's
 * "device cookie"). A browser that holds a valid device cookie for the account draws its own
 * budgets: its wrong codes spend only its own failure budget, its start requests draw its own
 * per-address budget, and its codes are never replaced from another browser. So a stranger on
 * another network cannot lock out a browser that holds a valid cookie. The cookie is not a
 * credential: it signs nobody in and opens nothing. Sign-out clears it.
 *
 * - Binding: the MAC covers the account's tenant id, so the cookie counts only for the account it
 *   was set for. The tenant id is not in the cookie; the server checks the MAC against the
 *   account that the code belongs to.
 * - Signing: HMAC-SHA256 under the control-plane key with its own label. A rotated key turns every
 *   cookie into an unknown one, which behaves exactly as no cookie.
 * - Lifetime: 400 days from the sign-in that set it, the longest that Chromium keeps a cookie.
 * - Rotation: every sign-in by code sets a new cookie with a new nonce and a new issue time, so a
 *   browser that signs in at least once in 400 days stays known. A browser holds one device
 *   cookie: a sign-in to another account replaces it.
 */
export const EXOMEM_SIGN_IN_DEVICE_COOKIE = "exomem_sign_in_device";
export const SIGN_IN_DEVICE_TTL_SECONDS = 400 * 24 * 60 * 60;
// The cookie goes only to the access routes: the code and start routes read it, sign-out clears it.
const COOKIE_PATH = "/api/exomem/access";
const LABEL = "exomem-sign-in-device:v1\0";
const NONCE_BYTES = 16;
// An issue time this far ahead of the server clock still counts, for clock skew between instances.
const CLOCK_SKEW_SECONDS = 5 * 60;
// `v1.<issued at, Unix seconds>.<nonce>.<MAC>`: a format check on the cookie's own closed shape.
const COOKIE_SHAPE = /^v1\.([0-9]{1,12})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

function mac(tenantId: string, issuedAt: number, nonce: string, key: Buffer): string {
  return createHmac("sha256", key)
    .update(LABEL, "utf8")
    .update(tenantId, "utf8")
    .update("\0", "utf8")
    .update(String(issuedAt), "utf8")
    .update("\0", "utf8")
    .update(nonce, "utf8")
    .digest("base64url");
}

export function mintSignInDeviceCookie(
  tenantId: string,
  input: { now?: Date; randomBytes?: RandomBytesSource; key?: Buffer } = {}
): string {
  const issuedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const nonce = (input.randomBytes ?? nodeRandomBytes)(NONCE_BYTES).toString("base64url");
  const key = input.key ?? controlPlaneKeyFromEnv();
  return `v1.${issuedAt}.${nonce}.${mac(tenantId, issuedAt, nonce, key)}`;
}

/**
 * The browser's own budget key when `cookie` is a live device cookie for `tenantId`, else null. A
 * missing, malformed, forged, expired or other account's cookie all answer null, the same as no
 * cookie, so the cookie changes no answer the code route gives.
 */
/** The cookie's parts when it has the cookie's shape and is in date, before any account check. */
function readSignInDeviceCookie(
  cookie: string | null,
  now: Date = new Date()
): { issuedAt: number; nonce: string; tag: string } | null {
  const match = cookie ? COOKIE_SHAPE.exec(cookie) : null;
  if (!match) return null;
  const issuedAt = Number(match[1]);
  const seconds = Math.floor(now.getTime() / 1000);
  if (issuedAt > seconds + CLOCK_SKEW_SECONDS || seconds - issuedAt >= SIGN_IN_DEVICE_TTL_SECONDS) {
    return null;
  }
  return { issuedAt, nonce: match[2]!, tag: match[3]! };
}

/**
 * Whether a cookie could be valid for some account: its shape and dates. The start route checks
 * this before it looks up the typed address's account, so junk cookies cost no database read.
 */
export function signInDeviceCookieWellFormed(cookie: string | null): boolean {
  return readSignInDeviceCookie(cookie) !== null;
}

export function knownSignInDevice(
  cookie: string | null,
  tenantId: string,
  input: { now?: Date; key?: Buffer } = {}
): string | null {
  const parts = readSignInDeviceCookie(cookie, input.now);
  if (!parts) return null;
  const expected = mac(
    tenantId,
    parts.issuedAt,
    parts.nonce,
    input.key ?? controlPlaneKeyFromEnv()
  );
  if (!constantTimeSecretEqual(expected, parts.tag)) return null;
  return `${tenantId} ${parts.nonce}`;
}

export function signInDeviceCookieFromRequest(request: Request): string | null {
  return cookieValue(request, EXOMEM_SIGN_IN_DEVICE_COOKIE);
}

/** Sets a new device cookie for the account this browser just signed in to. */
export function applySignInDeviceCookie(response: NextResponse, tenantId: string): void {
  response.cookies.set(EXOMEM_SIGN_IN_DEVICE_COOKIE, mintSignInDeviceCookie(tenantId), {
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: COOKIE_PATH,
    maxAge: SIGN_IN_DEVICE_TTL_SECONDS,
    httpOnly: true,
  });
}

/** Forgets this browser at sign-out: it counts as unknown until its next sign-in. */
export function clearSignInDeviceCookie(response: NextResponse): void {
  response.cookies.set(EXOMEM_SIGN_IN_DEVICE_COOKIE, "", {
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: COOKIE_PATH,
    maxAge: 0,
    httpOnly: true,
  });
}
