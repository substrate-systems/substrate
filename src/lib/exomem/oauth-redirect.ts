// Redirect shapes that the server's admission rules and the browser's hand-back both read. It holds
// no Node imports, so a page can use it; the rules that decide which client may register one stay in
// `oauth-client-admission`.

/** Whether `hostname` (as `URL.hostname` spells it) is this computer's loopback address. */
export function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

// A closed set of protocol tokens that their specifications fix, so a list is sound here: it names
// no vocabulary of meaning, and a scheme that a vendor invents never needs an entry. These are the
// web and transfer schemes that the admission rules judge on their own terms (RFC 8252 section 7.1
// reserves private-use schemes for what is outside them) and the schemes that run script, carry
// inline content, or read local or browser-internal content.
const NOT_PRIVATE_USE_PROTOCOLS: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "ws:",
  "wss:",
  "ftp:",
  "ftps:",
  "file:",
  "blob:",
  "data:",
  "javascript:",
  "vbscript:",
  "about:",
  "view-source:",
  "filesystem:",
]);

/**
 * Whether a redirect is a private-use URI scheme redirect (RFC 8252 section 7.1): an app's own
 * scheme, such as `cursor://anysphere.cursor-mcp/oauth/callback` or `com.example.app:/callback`.
 *
 * It must be hierarchical (`scheme:/` or `scheme://`), which refuses the opaque forms that open a
 * mail, phone or script action (`mailto:`, `tel:`, `javascript:`); carry no credentials or
 * fragment; and name more than one letter of scheme, since a single letter is a Windows drive
 * letter. The caller has already required the value to be its own canonical URL.
 */
export function isPrivateUseSchemeRedirect(url: URL): boolean {
  return (
    url.protocol.length > 2 &&
    !NOT_PRIVATE_USE_PROTOCOLS.has(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.href.startsWith(`${url.protocol}/`)
  );
}

/**
 * Whether a page may navigate to an app's own redirect: https, http on loopback only, or a
 * private-use scheme. The server builds the destination from the registered redirect; this is the
 * page's own check that a response alone cannot send it anywhere else.
 */
export function isFollowableAppRedirect(destination: string): boolean {
  try {
    const url = new URL(destination);
    if (url.protocol === "https:") return true;
    if (url.protocol === "http:") return isLoopbackHost(url.hostname);
    return isPrivateUseSchemeRedirect(url);
  } catch {
    return false;
  }
}

/**
 * Whether a sign-in page may follow a destination that a server response named: a path on this
 * site, or the app's own redirect. A page never leaves the site on a response alone; the server
 * builds the app redirect from the registered URL for the request this window started.
 */
export function isFollowableSignInDestination(destination: string): boolean {
  return destination.startsWith("/exomem/") || isFollowableAppRedirect(destination);
}
