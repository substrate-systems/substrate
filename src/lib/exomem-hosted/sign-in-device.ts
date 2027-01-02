import { createHmac, randomBytes as nodeRandomBytes } from "node:crypto";
import type { NextResponse } from "next/server";
import {
  constantTimeSecretEqual,
  controlPlaneKeyFromEnv,
  type RandomBytesSource,
} from "./security";
import type { CookieMove } from "./cookie-path-move";
import { cookieValue } from "./sessions";
import {
  API_PREFIX,
  clearRenamedCookie,
  renamedValue,
  setRenamedCookie,
  SIGN_IN_DEVICE_COOKIE,
} from "./renamed-cookies";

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
export const SIGN_IN_DEVICE_TTL_SECONDS = 400 * 24 * 60 * 60;
// The cookie goes only to the access routes, always under the current API prefix, whichever
// prefix set or clears it: the code and start routes read it, sign-out clears it. So sign-out
// reaches the one cookie a later move could not bring back. A page loaded before the rename reads
// only its former cookie, until that page reloads.
const ACCESS_PATH = "/access";
const CURRENT_ACCESS_PATH = `${API_PREFIX.name}${ACCESS_PATH}`;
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

/** The cookie's parts when it is a live device cookie for `tenantId`: shape, dates and MAC. */
function verifiedSignInDevice(
  cookie: string | null,
  tenantId: string,
  input: { now?: Date; key?: Buffer }
): { issuedAt: number; nonce: string } | null {
  const parts = readSignInDeviceCookie(cookie, input.now);
  if (!parts) return null;
  const expected = mac(
    tenantId,
    parts.issuedAt,
    parts.nonce,
    input.key ?? controlPlaneKeyFromEnv()
  );
  return constantTimeSecretEqual(expected, parts.tag) ? parts : null;
}

/**
 * The browser's own budget key when `cookie` is a live device cookie for `tenantId`, else null. A
 * missing, malformed, forged, expired or other account's cookie all answer null, the same as no
 * cookie, so the cookie changes no answer the code route gives.
 */
export function knownSignInDevice(
  cookie: string | null,
  tenantId: string,
  input: { now?: Date; key?: Buffer } = {}
): string | null {
  const device = verifiedSignInDevice(cookie, tenantId, input);
  return device && `${tenantId} ${device.nonce}`;
}

/**
 * When the sign-in to `tenantId` that set this cookie happened, or null for a cookie that
 * `knownSignInDevice` refuses. Only the check for browsers from before the release of
 * `email-owner-on-new-browser` reads it, so it can go 400 days after that release.
 */
export function signInDeviceIssuedAt(
  cookie: string | null,
  tenantId: string,
  input: { now?: Date; key?: Buffer } = {}
): Date | null {
  const device = verifiedSignInDevice(cookie, tenantId, input);
  return device && new Date(device.issuedAt * 1000);
}

export function signInDeviceCookieFromRequest(request: Request): string | null {
  return renamedValue(SIGN_IN_DEVICE_COOKIE, (name) => cookieValue(request, name));
}

/** Sets a new device cookie for the account this browser just signed in to. */
export function applySignInDeviceCookie(response: NextResponse, tenantId: string): void {
  setRenamedCookie(
    response,
    SIGN_IN_DEVICE_COOKIE,
    mintSignInDeviceCookie(tenantId),
    {
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: CURRENT_ACCESS_PATH,
      maxAge: SIGN_IN_DEVICE_TTL_SECONDS,
      httpOnly: true,
    },
    `${API_PREFIX.legacy}${ACCESS_PATH}`
  );
}

/** Forgets this browser at sign-out: it counts as unknown until its next sign-in. */
export function clearSignInDeviceCookie(response: NextResponse): void {
  clearRenamedCookie(
    response,
    SIGN_IN_DEVICE_COOKIE,
    {
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: CURRENT_ACCESS_PATH,
      httpOnly: true,
    },
    `${API_PREFIX.legacy}${ACCESS_PATH}`
  );
}

/** Moves a device cookie set under the former prefix; it keeps the 400 days its sign-in gave it. */
export const SIGN_IN_DEVICE_COOKIE_MOVE: CookieMove = {
  renamed: SIGN_IN_DEVICE_COOKIE,
  legacyPath: `${API_PREFIX.legacy}${ACCESS_PATH}`,
  next(value) {
    const parts = readSignInDeviceCookie(value);
    if (!parts) return null;
    const age = Math.max(0, Math.floor(Date.now() / 1000) - parts.issuedAt);
    return {
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: CURRENT_ACCESS_PATH,
      maxAge: SIGN_IN_DEVICE_TTL_SECONDS - age,
      httpOnly: true,
    };
  },
};
