import type { NextResponse } from "next/server";

/**
 * The browser cookies, under the product's current name. Each cookie is written under `name` and
 * read under `name` first, then under `legacy`, the name it had before the rename. Every write of a
 * cookie expires its former name. A browser sends a cookie only to URLs under the cookie's path:
 * - A cookie at the root path (the session, the CSRF token, the OAuth cookies, the theme) reaches
 *   every route, so a browser that holds only its former name stays signed in and keeps its theme.
 * - A cookie scoped to an API path (the sign-in and access-log cookies) never reaches a route under
 *   the current prefix when it was set under the former one. The pages move those cookies once,
 *   through `cookie-path-move.ts`, before their first call that reads one.
 * A `legacy` name can go once its cookie's longest life has passed since the rename shipped: 400
 * days for the sign-in device cookie, 7 days for the session, a day or less for the rest.
 *
 * This file has no runtime imports: the browser bundle and the theme's inline script read it.
 */
export type RenamedCookie = { readonly name: string; readonly legacy: string };

export const SESSION_COOKIE = { name: "evermatter_session", legacy: "exomem_session" } as const;
export const CSRF_COOKIE = { name: "evermatter_csrf", legacy: "exomem_csrf" } as const;
export const MAGIC_CHALLENGE_COOKIE = {
  name: "evermatter_magic_challenge",
  legacy: "exomem_magic_challenge",
} as const;
export const ACCESS_RECOVERY_COOKIE = {
  name: "evermatter_access_recovery",
  legacy: "exomem_access_recovery",
} as const;
export const SIGN_IN_DEVICE_COOKIE = {
  name: "evermatter_sign_in_device",
  legacy: "exomem_sign_in_device",
} as const;
export const OAUTH_CONTINUITY_COOKIE = {
  name: "evermatter_oauth_tx",
  legacy: "exomem_oauth_tx",
} as const;
export const OAUTH_FORM_NONCE_COOKIE = {
  name: "evermatter_oauth_form_nonce",
  legacy: "exomem_oauth_form_nonce",
} as const;
export const ACCESS_LOG_SESSION_COOKIE = {
  name: "evermatter_access_log_session",
  legacy: "exomem_access_log_session",
} as const;
export const ACCESS_LOG_CHALLENGE_COOKIE = {
  name: "evermatter_access_log_challenge",
  legacy: "exomem_access_log_challenge",
} as const;
/**
 * The second step's and the recovery session's cookies, new since the rename: no browser holds a
 * former name, so each has only its current one.
 */
export const SIGN_IN_PENDING_COOKIE = { name: "evermatter_sign_in_pending" } as const;
export const RECOVERY_SESSION_COOKIE = { name: "evermatter_recovery_session" } as const;
export const RECOVERY_CSRF_COOKIE = { name: "evermatter_recovery_csrf" } as const;
/** The random token of a browser that signed an owner in (`recorded-browsers.ts`). */
export const RECORDED_BROWSER_COOKIE = { name: "evermatter_recorded_browser" } as const;
/** The theme snapshot cookie's name is this prefix and the session's theme binding. */
export const THEME_COOKIE_PREFIX = {
  name: "evermatter_theme_v2_",
  legacy: "exomem_theme_v2_",
} as const;

/**
 * The double-submit header. The browser sends the CSRF cookie's value in it; a page loaded before
 * the rename still sends the former name.
 */
export const CSRF_HEADER = { name: "x-evermatter-csrf", legacy: "x-exomem-csrf" } as const;

/**
 * The value under the current name, else under the former name. An empty value counts as absent,
 * so the browser's and the server's readers pick the same cookie.
 */
export function renamedValue(
  renamed: RenamedCookie,
  read: (name: string) => string | null | undefined
): string | null {
  return read(renamed.name) || read(renamed.legacy) || null;
}

/** The two API prefixes: the current one and the one from before the rename, which still serves. */
export const API_PREFIX = { name: "/api/evermatter", legacy: "/api/exomem" } as const;

/**
 * The API prefix a request came in on. A cookie scoped to an API path takes its path from it, so a
 * page loaded before the rename, which still calls the former prefix, receives the cookie it set.
 */
export function apiPrefixOf(request: Request): string {
  return new URL(request.url).pathname.startsWith(`${API_PREFIX.name}/`)
    ? API_PREFIX.name
    : API_PREFIX.legacy;
}

export type CookieOptions = NonNullable<Parameters<NextResponse["cookies"]["set"]>[2]>;

export function expired(options: CookieOptions, path: string | undefined): CookieOptions {
  const rest = { ...options };
  delete rest.expires;
  return { ...rest, ...(path === undefined ? {} : { path }), maxAge: 0 };
}

/**
 * Writes the cookie under its current name and expires its former name where a browser may hold it:
 * - `former` is a path: the former cookie lived at that path. A path-scoped cookie never reaches
 *   the route that reads it under the current prefix, so its former name always expires.
 * - `former` is a boolean: the cookie and its former name live at the same path, and `former`
 *   says whether the request carried the former name. Only then does it expire, so a browser that
 *   never held it gets no Set-Cookie under the former name.
 */
export function setRenamedCookie(
  response: NextResponse,
  renamed: RenamedCookie,
  value: string,
  options: CookieOptions,
  former: string | boolean
): void {
  response.cookies.set(renamed.name, value, options);
  if (former === false) return;
  response.cookies.set(
    renamed.legacy,
    "",
    expired(options, typeof former === "string" ? former : options.path)
  );
}

/** Expires the cookie under both names. */
export function clearRenamedCookie(
  response: NextResponse,
  renamed: RenamedCookie,
  options: CookieOptions,
  legacyPath: string | undefined = options.path
): void {
  response.cookies.set(renamed.name, "", expired(options, options.path));
  response.cookies.set(renamed.legacy, "", expired(options, legacyPath));
}
