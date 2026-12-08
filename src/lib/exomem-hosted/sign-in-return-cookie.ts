/**
 * The sign-in return of a Cloud download, carried on the server side only. The download
 * route writes it when a signed-out person follows a download link; the completion
 * endpoints read it, and whichever consumes it first clears it.
 *
 * The sign-in page's document is readable by the challenge script the page loads, so the
 * return never enters it — not in its address, not in its payload, not in its storage. It
 * lives only in this HttpOnly cookie for the length of one sign-in window. The page
 * itself never reads it: a signed-in person is served by the download route directly,
 * and a fixed cookie path could not follow the page's own address across hosts.
 *
 * The scope is `/api` rather than one prefix: both the current and the kept former
 * spellings serve the completion routes, and the admitted return keeps the spelling the
 * original link carried. The download route is under the scope too, so a signed-in
 * arrival back at the file expends a return that no completion consumed.
 */

import type { NextResponse } from "next/server";
import { OWNER_SIGN_IN_TTL_MS } from "../exomem/access-limits";
import { cloudDownloadReturnPath } from "../exomem/cloud-download-return";
import { cookieValue } from "./cookie-value";

export const SIGN_IN_RETURN_API_COOKIE = "evermatter_sign_in_return_api";

const API_PATH = "/api";
const MAX_AGE_SECONDS = Math.floor(OWNER_SIGN_IN_TTL_MS / 1000);

function attributes(path: string, maxAgeSeconds: number): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

function serialized(name: string, value: string, path: string, maxAgeSeconds: number): string {
  return `${name}=${value}${attributes(path, maxAgeSeconds)}`;
}

// A browser caps one cookie — name and value together — at 4096 bytes and drops a larger
// one silently, which would sign the person in to Home for no visible reason.
const COOKIE_BYTES_MAX = 4096;

/** The Set-Cookie value that stores an admitted return, for the detour redirect's raw
 * response — or null when the pair would pass the browser's per-cookie budget, so the
 * caller expires instead and no older return survives. The admitted return is already
 * cookie-safe — URLSearchParams percent-encodes everything a cookie may not carry — so
 * it is stored as it is, not encoded a second time. */
export function signInReturnCookieHeader(downloadReturn: string): string | null {
  if (downloadReturn.length + SIGN_IN_RETURN_API_COOKIE.length + 1 > COOKIE_BYTES_MAX) return null;
  return serialized(SIGN_IN_RETURN_API_COOKIE, downloadReturn, API_PATH, MAX_AGE_SECONDS);
}

/** The Set-Cookie value that expires the return, for a raw response. */
export function clearSignInReturnCookieHeader(): string {
  return serialized(SIGN_IN_RETURN_API_COOKIE, "", API_PATH, 0);
}

/** Expires the cookie on a route handler's response. */
export function clearSignInReturnCookie(response: NextResponse): void {
  response.cookies.set(SIGN_IN_RETURN_API_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 0,
    path: API_PATH,
  });
}

/** Whether the request carries the return cookie at all, admitted or not. */
export function requestHasSignInReturn(request: Request): boolean {
  return cookieValue(request, SIGN_IN_RETURN_API_COOKIE) !== null;
}

/** The admitted return a request carries, or null. Encoded at write, so a vault path's
 * own characters can never break the cookie; re-admitted at every read, because a cookie
 * is the browser's word, not the server's. */
function admittedReturn(raw: string | null): string | null {
  if (!raw) return null;
  return cloudDownloadReturnPath(raw);
}

/**
 * A completed sign-in's pending return, read once. `destination` applies it: when the
 * request carries an admitted return and the completion is a plain sign-in — a null flow destination, the
 * browser goes back to the download it came from — a destination the flow itself computed
 * (an app's consent, a recovery, an invitation) always wins. `clear` expires the cookie
 * on the response whenever the request carried one, so the return is spent by the first
 * completion that reads it. The two steps are separate because the destination must be
 * final before the response body is built, while the clearing writes on it after.
 */
export type PendingSignInReturn = {
  destination(flowDestination: string | null): string;
  clear(response: NextResponse): void;
};

export function pendingSignInReturn(request: Request): PendingSignInReturn {
  const raw = cookieValue(request, SIGN_IN_RETURN_API_COOKIE);
  const admitted = admittedReturn(raw);
  return {
    // A null destination is the plain sign-in's explicit "no flow of its own": only then
    // does the return apply. Any string — even "/exomem/home" — is a flow's own answer.
    destination: (flowDestination) => flowDestination ?? admitted ?? "/exomem/home",
    clear: (response) => {
      if (raw) clearSignInReturnCookie(response);
    },
  };
}
