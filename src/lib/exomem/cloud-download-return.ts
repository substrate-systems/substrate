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

// The same bound the route puts on `path`.
const MAX_PATH_CHARS = 4096;

/**
 * The one path a sign-in may return to, or null. `value` is read with the URL API
 * against `origin` — never a regex — so encodings and dot segments resolve as the
 * browser resolves them, and only an answer on the sign-in origin's own download route
 * is admitted. The admitted path is rebuilt with only `path`, so a return can never
 * carry a ticket or another parameter.
 */
export function cloudDownloadReturnPath(
  value: string | null | undefined,
  origin: string
): string | null {
  // A return is a relative path that starts with one slash: "//host", a bare relative
  // string and a backslash — which the URL parser reads as a slash — are refused before
  // the URL check, whatever they would resolve to.
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\")
  ) {
    return null;
  }
  let base: URL;
  let url: URL;
  try {
    base = new URL(origin);
    url = new URL(value, base);
  } catch {
    return null;
  }
  if (url.origin !== base.origin) return null;
  if (!DOWNLOAD_ROUTES.has(url.pathname)) return null;
  const paths = url.searchParams.getAll("path");
  if (paths.length !== 1 || paths[0] === "" || paths[0].length > MAX_PATH_CHARS) return null;
  return `${url.pathname}?${new URLSearchParams({ path: paths[0] })}`;
}
