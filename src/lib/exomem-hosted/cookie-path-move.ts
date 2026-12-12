import { NextResponse } from "next/server";
import { expired, type CookieOptions, type RenamedCookie } from "./renamed-cookies";
import { cookieValue } from "./sessions";

/**
 * A cookie that a browser may still hold at its path under the former API prefix. A browser sends
 * a cookie only to URLs under its path, so a page that calls the current prefix never receives it.
 */
export type CookieMove = {
  renamed: RenamedCookie;
  /** The path the cookie had under the former prefix. */
  legacyPath: string;
  /**
   * The cookie's attributes at its current path, with the lifetime that `value` has left, or null
   * when `value` is not a live cookie that the server sets: that cookie is only expired.
   */
  next: (value: string) => CookieOptions | null | Promise<CookieOptions | null>;
};

/**
 * The answer of a move route, which sits under the former paths. Each cookie that arrived under
 * either name moves, value unchanged, to its current name at its current path, and both names
 * expire at the former path. Nothing arrived: 204 with no Set-Cookie, so a repeated call is free.
 */
export async function moveCookies(
  request: Request,
  moves: readonly CookieMove[]
): Promise<NextResponse> {
  const response = new NextResponse(null, {
    status: 204,
    headers: { "cache-control": "no-store" },
  });
  const formerCopies = new NextResponse(null);
  for (const move of moves) {
    const current = cookieValue(request, move.renamed.name);
    const legacy = cookieValue(request, move.renamed.legacy);
    // A page loaded before the rename sets the current name at the former path; it is the newer one.
    const value = current ?? legacy;
    if (!value) continue;
    const options = await move.next(value);
    if (options) response.cookies.set(move.renamed.name, value, options);
    const expiry = expired(
      { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" },
      move.legacyPath
    );
    if (current) formerCopies.cookies.set(move.renamed.name, "", expiry);
    if (legacy) formerCopies.cookies.set(move.renamed.legacy, "", expiry);
  }
  // `cookies` keeps one entry per name, so the current name cannot be set at its new path and
  // expired at its former path in one map. The expiries are appended last: a later
  // `response.cookies.set` would rewrite the Set-Cookie header and drop them.
  for (const header of formerCopies.headers.getSetCookie()) {
    response.headers.append("set-cookie", header);
  }
  return response;
}
