import type { NextResponse } from "next/server";

/**
 * The browser cookies, under the product's current name. Each cookie is written under `name` and
 * read under `name` first, then under `legacy`, the name it had before the rename. So a browser
 * that holds only a former cookie stays signed in, finishes a sign-in or consent it started, and
 * keeps its theme. Every write of a cookie expires its former name. A `legacy` name can go once
 * its cookie's longest life has passed since the rename shipped: 400 days for the sign-in device
 * cookie, 7 days for the session, a day or less for the rest.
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

type CookieOptions = NonNullable<Parameters<NextResponse["cookies"]["set"]>[2]>;

function expired(options: CookieOptions, path: string | undefined): CookieOptions {
  const rest = { ...options };
  delete rest.expires;
  return { ...rest, ...(path === undefined ? {} : { path }), maxAge: 0 };
}

/**
 * Writes the cookie under its current name and expires its former name. `legacyPath` is where
 * the former cookie lived, when that differs from the new cookie's path.
 */
export function setRenamedCookie(
  response: NextResponse,
  renamed: RenamedCookie,
  value: string,
  options: CookieOptions,
  legacyPath: string | undefined = options.path
): void {
  response.cookies.set(renamed.name, value, options);
  response.cookies.set(renamed.legacy, "", expired(options, legacyPath));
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
