/**
 * The sign-in return of a Cloud download, carried on the server side only. The download
 * route writes it when a signed-out person follows a download link; the sign-in page and
 * the completion endpoints read it, and whichever consumes it first clears both cookies.
 *
 * The sign-in page's document is readable by the challenge script the page loads, so the
 * return never enters it — not in its address, not in its payload, not in its storage. It
 * lives only in these HttpOnly cookies for the length of one sign-in window.
 *
 * Two cookies carry the one value because a cookie's path is a single prefix and the
 * readers share none: the page-scoped one reaches only the sign-in page (the
 * existing-session branch), the API-scoped one reaches the completion endpoints and the
 * download route the return leads back to. The API scope is `/api` rather than one
 * prefix: both the current and the kept former spellings serve those routes, and the
 * admitted return keeps the spelling the original link carried. Clearing needs no
 * matching request path — any response may expire any path — so each consumer expires
 * both, and a value can never outlive the first use.
 */

import type { NextResponse } from "next/server";
import { OWNER_SIGN_IN_TTL_MS } from "../exomem/access-limits";
import { cloudDownloadReturnPath } from "../exomem/cloud-download-return";

// The cookie read is a few lines of pure parsing, repeated here rather than imported
// from sessions.ts: a test that mocks the session layer must never break the return's
// own admission.
function cookieValue(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim() || null;
    }
  }
  return null;
}

export const SIGN_IN_RETURN_PAGE_COOKIE = "evermatter_sign_in_return";
export const SIGN_IN_RETURN_API_COOKIE = "evermatter_sign_in_return_api";

const PAGE_PATH = "/exomem/sign-in";
const API_PATH = "/api";
const MAX_AGE_SECONDS = Math.floor(OWNER_SIGN_IN_TTL_MS / 1000);

function attributes(path: string, maxAgeSeconds: number): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

function serialized(name: string, value: string, path: string, maxAgeSeconds: number): string {
  return `${name}=${value}${attributes(path, maxAgeSeconds)}`;
}

/** The two Set-Cookie values that store an admitted return, for the detour redirect's raw response. */
export function signInReturnCookieHeaders(downloadReturn: string): string[] {
  const value = encodeURIComponent(downloadReturn);
  return [
    serialized(SIGN_IN_RETURN_PAGE_COOKIE, value, PAGE_PATH, MAX_AGE_SECONDS),
    serialized(SIGN_IN_RETURN_API_COOKIE, value, API_PATH, MAX_AGE_SECONDS),
  ];
}

/** The two Set-Cookie values that expire the return, for a raw response. */
export function clearSignInReturnCookieHeaders(): string[] {
  return [
    serialized(SIGN_IN_RETURN_PAGE_COOKIE, "", PAGE_PATH, 0),
    serialized(SIGN_IN_RETURN_API_COOKIE, "", API_PATH, 0),
  ];
}

/** Expires both cookies on a route handler's response. */
export function clearSignInReturnCookies(response: NextResponse): void {
  const secure = process.env.NODE_ENV === "production";
  const common = { httpOnly: true, secure, sameSite: "lax" as const, maxAge: 0 };
  response.cookies.set(SIGN_IN_RETURN_PAGE_COOKIE, "", { ...common, path: PAGE_PATH });
  response.cookies.set(SIGN_IN_RETURN_API_COOKIE, "", { ...common, path: API_PATH });
}

/** The admitted return a request carries, or null. Encoded at write, so a vault path's
 * own characters can never break the cookie; re-admitted at every read, because a cookie
 * is the browser's word, not the server's. */
function admittedReturn(raw: string | null): string | null {
  if (!raw) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return cloudDownloadReturnPath(decoded);
}

/** The admitted return of the page-scoped cookie value, or null. */
export function signInReturnFromPageValue(value: string | null | undefined): string | null {
  return admittedReturn(value ?? null);
}

/**
 * A completed sign-in's pending return, read once. `destination` applies it: when the
 * request carries an admitted return and the destination is the server's default, the
 * browser goes back to the download it came from — a destination the flow itself computed
 * (an app's consent, a recovery, an invitation) always wins. `clear` expires both cookies
 * on the response whenever the request carried one, so the return is spent by the first
 * completion that reads it. The two steps are separate because the destination must be
 * final before the response body is built, while the clearing writes on it after.
 */
export type PendingSignInReturn = {
  destination(fallback: string): string;
  clear(response: NextResponse): void;
};

export function pendingSignInReturn(request: Request): PendingSignInReturn {
  const raw = cookieValue(request, SIGN_IN_RETURN_API_COOKIE);
  const admitted = admittedReturn(raw);
  return {
    destination: (fallback) =>
      admitted !== null && fallback === "/exomem/home" ? admitted : fallback,
    clear: (response) => {
      if (raw) clearSignInReturnCookies(response);
    },
  };
}
