/**
 * The one place a sign-in may send the browser back to after signing in: the Cloud
 * download route it came from (`/api/evermatter/cloud/download`, and its kept
 * `/api/exomem` spelling), carrying only the `path` parameter the route reads. The
 * download redirect writes it and the sign-in page and follow admit it again; anything
 * else — a protocol-relative or absolute address, another route, a scheme, a ticket —
 * is refused, so a `return` in a link cannot send a signed-in browser anywhere but back
 * to the file it asked for.
 */

/** The query parameter on the sign-in address that carries the return path. */
export const SIGN_IN_RETURN_PARAM = "return";

// Both spellings serve the route: /api/evermatter is the current name, /api/exomem the
// kept alias (src/app/api/*/cloud/download/route.ts).
const DOWNLOAD_ROUTES = new Set(["/api/evermatter/cloud/download", "/api/exomem/cloud/download"]);

// Longer than any vault path the cell accepts, short enough for a URL every proxy carries.
const MAX_PATH_CHARS = 4096;

// A return resolves against this fixed base, never a live origin, so admitting one can
// neither depend on the environment's configured address nor throw for a missing one
// (as settledCheckoutDestination parses in hosted-browser.ts).
const RETURN_BASE = "https://origin.invalid";

/**
 * The `path` the download route reads: exactly one, non-empty, within the bound —
 * or null when the URL names it otherwise. The route and the return admission share
 * this one rule.
 */
export function cloudDownloadPath(url: URL): string | null {
  const paths = url.searchParams.getAll("path");
  if (paths.length !== 1 || paths[0] === "" || paths[0].length > MAX_PATH_CHARS) return null;
  return paths[0];
}

/**
 * The one path a sign-in may return to, or null. `value` is read with the URL API
 * against a fixed internal base — never a regex — so encodings and dot segments resolve
 * as the browser resolves them, and only an answer on the download route is admitted.
 * The admitted path is rebuilt with only `path`, so a return can never carry a ticket
 * or another parameter.
 */
export function cloudDownloadReturnPath(value: string | null | undefined): string | null {
  // A return is a relative path that starts with one slash: "//host", a bare relative
  // string, a backslash — which the URL parser reads as a slash — and the tab, newline
  // and return characters the parser strips are refused before the URL check, whatever
  // they would resolve to.
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    value.includes("\t") ||
    value.includes("\n") ||
    value.includes("\r")
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value, RETURN_BASE);
  } catch {
    return null;
  }
  if (url.origin !== RETURN_BASE) return null;
  if (!DOWNLOAD_ROUTES.has(url.pathname)) return null;
  const path = cloudDownloadPath(url);
  if (path === null) return null;
  return `${url.pathname}?${new URLSearchParams({ path })}`;
}
