import { isProductRootPath } from "../exomem/product-pages";
import { ExomemHostedError } from "./errors";

type Env = Record<string, string | undefined>;

const DEVELOPMENT_DEFAULT_ORIGIN = "https://substratesystems.io";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function parseHostAuthority(
  authority: string | null | undefined,
  protocol: string
): URL | null {
  // A Host field may carry a port, but cannot carry other URL components.
  if (!authority || /[\\/?#@%\s]/u.test(authority)) return null;
  try {
    return new URL(`${protocol}//${authority}`);
  } catch {
    return null;
  }
}

export function withoutDnsRootDot(hostname: string): string {
  return hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
}

function invalidPublicBaseUrl(): ExomemHostedError {
  return new ExomemHostedError({
    code: "PUBLIC_BASE_URL_INVALID",
    status: 500,
    message: "public Evermatter URL configuration is invalid",
  });
}

export function parseExomemPublicBaseUrl(
  value: string | undefined,
  environment = process.env.NODE_ENV
): string {
  const configured =
    value ?? (environment === "production" ? undefined : DEVELOPMENT_DEFAULT_ORIGIN);
  if (!configured) throw invalidPublicBaseUrl();
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw invalidPublicBaseUrl();
  }
  const safeHttps = url.protocol === "https:";
  const safeDevelopmentHttp =
    environment !== "production" && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (
    (!safeHttps && !safeDevelopmentHttp) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw invalidPublicBaseUrl();
  }
  return url.origin;
}

/** The public base origin. On the web app it is where sign-in serves; on the gateway the same
 * setting is only the base for its web-service calls, so do not read it there as the sign-in host. */
export function exomemPublicBaseUrlFromEnv(): string {
  return signInAppOrigin();
}

/**
 * The product's own site (`EVERMATTER_SITE_ORIGIN`, evermatter.ai), or null while it is off.
 * product-site.ts routes it; the page addresses below follow it. The gateway reads the setting
 * as `EXOMEM_SITE_ORIGIN`, because its startup renames every `EVERMATTER_` setting
 * (exomem-gateway/env-aliases.ts).
 */
export function productSiteOrigin(env: Env = process.env): string | null {
  const raw = (env.EVERMATTER_SITE_ORIGIN ?? env.EXOMEM_SITE_ORIGIN)?.trim();
  if (!raw) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("EVERMATTER_SITE_ORIGIN must be a bare HTTPS origin");
  }
  return url.origin;
}

/**
 * The origin where sign-in and the rest of the app pages serve: the configured public
 * base origin, even while the product site serves on its own host. The session cookie
 * is host-only there, so a route whose answer needs the session — the download route's
 * host move and sign-in redirect, the authorize route's move — names this origin, never
 * `personFacingAppOrigin`.
 */
export function signInAppOrigin(env: Env = process.env): string {
  return parseExomemPublicBaseUrl(
    env.EXOMEM_PUBLIC_BASE_URL,
    env.NODE_ENV as NodeJS.ProcessEnv["NODE_ENV"]
  );
}

/**
 * The address a request moves to when it arrives on a host other than the one where
 * sign-in serves: the same path and query on `signInAppOrigin`, because the session
 * cookie is host-only there. Null when the request already names that host, or names
 * none — a missing Host is left where it is rather than moved on a guess. Each route
 * turns the target into its own redirect response.
 */
export function signInHostMoveTarget(
  request: Request,
  url: URL,
  env: Env = process.env
): URL | null {
  const host = request.headers.get("host")?.toLowerCase();
  const base = signInAppOrigin(env);
  if (!host || host === new URL(base).host) return null;
  // Set the parts on the base, never resolve a string against it: a path such as
  // "//other.example/x" would otherwise name another host.
  const target = new URL(base);
  target.pathname = url.pathname;
  target.search = url.search;
  return target;
}

/**
 * The origin a link a person follows names when the product site may serve or redirect
 * it: the product site's while it serves (its redirects land app pages on the host
 * where sign-in serves), the web-API base otherwise. The cell takes it for the
 * person-facing links its replies carry, and Home links take it. A route whose own
 * answer needs the session — a move between hosts or a redirect to sign-in — names
 * `signInAppOrigin` instead, because the session cookie is host-only there.
 */
export function personFacingAppOrigin(publicBaseUrl: string, env: Env = process.env): string {
  return productSiteOrigin(env) ?? publicBaseUrl;
}

/**
 * The address of a product page on `origin`, from its route path under /exomem (with any query
 * or fragment). The product site serves its pages at the root, so the prefix goes there; every
 * other origin (the company site, a development host) serves them under /exomem.
 */
export function exomemPageUrl(origin: string, path: string, env: Env = process.env): URL {
  const url = new URL(path, `${origin}/`);
  if (url.origin !== productSiteOrigin(env)) return url;
  const rest = url.pathname.slice("/exomem".length);
  if (url.pathname === "/exomem") url.pathname = "/";
  else if (url.pathname.startsWith("/exomem/") && isProductRootPath(rest)) url.pathname = rest;
  return url;
}

/**
 * A route path as the same-origin path that `host` serves it at, for a server redirect, so the
 * browser makes one hop instead of a second 308. An absent or malformed Host keeps the route form,
 * which every host still answers.
 */
export function appPagePathOn(
  host: string | null,
  routePath: string,
  env: Env = process.env
): string {
  if (!host) return routePath;
  try {
    const url = exomemPageUrl(`https://${host}`, routePath, env);
    return `${url.pathname}${url.search}`;
  } catch {
    return routePath;
  }
}

/** A page's address on the public base origin, where sign-in, consent and Home serve. */
export function exomemPublicPageUrl(path: string): URL {
  return exomemPageUrl(exomemPublicBaseUrlFromEnv(), path);
}

export function exomemPublicFragmentUrl(
  baseUrl: string,
  path: string,
  token: string,
  env: Env = process.env
): string {
  const url = exomemPageUrl(parseExomemPublicBaseUrl(baseUrl), path, env);
  url.hash = token;
  return url.toString();
}

/** Home's address under a public base URL, with an optional link target within the page. */
export function exomemHomeUrl(
  publicBaseUrl: string,
  fragment?: string,
  env: Env = process.env
): string {
  const url = exomemPageUrl(publicBaseUrl, "/exomem/home", env);
  if (fragment) url.hash = fragment;
  return url.toString();
}
