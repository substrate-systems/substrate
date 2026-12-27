/**
 * The product's own public site (evermatter.ai). `EVERMATTER_SITE_ORIGIN` turns it on.
 * Unset, the product pages live only under /exomem on the company site, as before.
 * Set, the public product pages serve at that origin's root and their old company-site paths
 * redirect there with a 308. App pages (sign-in, setup, Home, consent, operator and the rest)
 * serve on the origin `EXOMEM_PUBLIC_BASE_URL` names: at its root when that origin is the product
 * site, under /exomem anywhere else. Every other host and form redirects to that address, with a
 * 307 when it changes host. API and /.well-known routes are never redirected or rewritten;
 * authorize redirects a GET on another host to the base origin itself (its route.ts).
 *
 * next.config.ts imports this file, so it uses relative imports and no Next runtime APIs.
 */

import {
  exomemPageUrl,
  parseExomemPublicBaseUrl,
  parseHostAuthority,
  productSiteOrigin,
  withoutDnsRootDot,
} from "../exomem-hosted/public-origin";
import { PRODUCT_APP_PAGES, PRODUCT_PUBLIC_PAGES } from "./product-pages";

// The product's legacy host: a protocol constant that stored links, checkouts and the old MCP
// host's issuer still name; it retires with that host (move-cloud-to-evermatter-hosts D2).
const COMPANY_ORIGIN = "https://substratesystems.io";

type Env = Record<string, string | undefined>;

/** Whether `origin` is the product's legacy host, whose issuer retires with that host. */
export function isCompanyOrigin(origin: string): boolean {
  return origin === COMPANY_ORIGIN;
}

/** The product site's host for the theme rule on <html>, or null while the site is off. */
export function productSiteHost(env: Env = process.env): string | null {
  const origin = productSiteOrigin(env);
  return origin ? new URL(origin).hostname : null;
}

/** Where the app pages live; the company site while the value is unset. */
function productAppOrigin(env: Env = process.env): string {
  const raw = env.EXOMEM_PUBLIC_BASE_URL?.trim();
  return raw
    ? parseExomemPublicBaseUrl(raw, env.NODE_ENV as NodeJS.ProcessEnv["NODE_ENV"])
    : COMPANY_ORIGIN;
}

/**
 * The origins the app pages and the OAuth issuer serve on, or served on before sign-in moved: the
 * configured app origin, the product site and the company site. An address that a person, Paddle
 * or an OAuth client stored under one of them stays the app's own after a switch or a rollback.
 */
export function appOrigins(appOrigin: string, env: Env = process.env): string[] {
  const origins = [appOrigin, productSiteOrigin(env), COMPANY_ORIGIN];
  return [...new Set(origins.filter((origin): origin is string => origin !== null))];
}

/** The app origin matching the request authority, with the configured app origin as fallback. */
export function appOriginOnHost(
  host: string | null,
  appOrigin: string,
  env: Env = process.env
): string {
  if (!host) return appOrigin;
  let alternate: string | undefined;
  for (const origin of appOrigins(appOrigin, env)) {
    const configured = new URL(origin);
    const requested = parseHostAuthority(host, configured.protocol);
    if (!requested) continue;
    // A configured hostname takes precedence over another origin's DNS alias.
    if (requested.host === configured.host) return origin;
    if (
      !alternate &&
      requested.port === configured.port &&
      withoutDnsRootDot(requested.hostname) === withoutDnsRootDot(configured.hostname)
    )
      alternate = origin;
  }
  return alternate ?? appOrigin;
}

/**
 * Whether the product site serves every product page at its root: the site is on and the app
 * pages serve there too. Links name the root form only then (product-href.ts).
 */
export function productPagesAtRoot(env: Env = process.env): boolean {
  const origin = productSiteOrigin(env);
  return origin !== null && productAppOrigin(env) === origin;
}

function isPublicPage(path: string): boolean {
  if (path === "/exomem") return true;
  const page = /^\/exomem\/([^/]+)$/.exec(path)?.[1];
  return page !== undefined && (PRODUCT_PUBLIC_PAGES as readonly string[]).includes(page);
}

/** The absolute URL a product page should canonicalise to; company origin when the site is off. */
export function productPageUrl(path: string, env: Env = process.env): string {
  const origin = productSiteOrigin(env);
  const home = origin && isPublicPage(path) ? origin : productAppOrigin(env);
  return exomemPageUrl(home, path, env).toString();
}

// The icon addresses at the site root that apps and search engines ask for without reading a page.
// The files in public/ hold the company's mark, so the product host answers them with its own.
const PRODUCT_ICONS: Record<string, string> = {
  "/favicon.ico": "favicon.ico",
  "/favicon-16x16.png": "favicon-16.png",
  "/favicon-32x32.png": "favicon-32.png",
  "/apple-touch-icon.png": "apple-touch-icon.png",
  "/android-chrome-192x192.png": "icon-192.png",
  "/android-chrome-512x512.png": "icon-512.png",
  "/site.webmanifest": "site.webmanifest",
};

function hostPattern(hostname: string): string {
  return hostname.replace(/\./g, "\\.");
}

type Has = { type: "host"; value: string }[];
type Redirect = { source: string; destination: string; permanent: boolean; has: Has };
type Rewrite = { source: string; destination: string; has: Has };

/** Host-matched redirects and rewrites for next.config.ts; empty while the site is off. */
export function productSiteRoutes(env: Env = process.env): {
  redirects: Redirect[];
  rewrites: Rewrite[];
} {
  const origin = productSiteOrigin(env);
  if (!origin) return { redirects: [], rewrites: [] };
  const productHost = new URL(origin).hostname;
  const appOrigin = productAppOrigin(env);
  // The www hosts redirect to their bare host, so an app origin on one would loop every app page.
  const appHost = new URL(appOrigin).hostname;
  if (appHost === `www.${productHost}` || appHost === `www.${new URL(COMPANY_ORIGIN).hostname}`) {
    throw new Error("EXOMEM_PUBLIC_BASE_URL must name a bare host, not a www host");
  }
  const product: Has = [{ type: "host", value: hostPattern(productHost) }];
  const productWww: Has = [{ type: "host", value: hostPattern(`www.${productHost}`) }];
  const company: Has = [
    { type: "host", value: `(www\\.)?${hostPattern(new URL(COMPANY_ORIGIN).hostname)}` },
  ];
  const pages = PRODUCT_PUBLIC_PAGES.join("|");
  const apps = PRODUCT_APP_PAGES.join("|");
  // The app pages sit at the product site's root only while the app origin is that site.
  const appsAtRoot = productPagesAtRoot(env);
  const appPage = `/:page(${apps})/:path*`;
  const prefixedAppPage = `/exomem/:page(${apps})/:path*`;
  const appPageHome = appsAtRoot ? `${appOrigin}/:page/:path*` : `${appOrigin}/exomem/:page/:path*`;
  // Any other /exomem path (the OG image, a retired page) keeps its form on the app origin. A
  // dotted path is an asset (images, icons); it serves on either host.
  const otherPath = "/exomem/:path((?!.*\\.).*)";
  const redirect = (source: string, destination: string, has: Has): Redirect => ({
    source,
    destination,
    permanent: true,
    has,
  });
  // A redirect between hosts for an app page reverses at the switch and at a rollback. A browser
  // keeps a 308 for good, so a cached one would loop; these stay 307.
  const toAppOrigin = (source: string, destination: string, has: Has): Redirect => ({
    source,
    destination,
    permanent: false,
    has,
  });
  return {
    redirects: [
      redirect("/:path*", `${origin}/:path*`, productWww),
      // On the product host, the /exomem prefix is redundant for public pages, and for app
      // pages while they serve there; otherwise app pages serve only on the app origin.
      redirect("/exomem", "/", product),
      redirect(`/exomem/:page(${pages})`, "/:page", product),
      ...(appsAtRoot
        ? [redirect(prefixedAppPage, "/:page/:path*", product)]
        : [
            toAppOrigin(appPage, appPageHome, product),
            toAppOrigin(otherPath, `${appOrigin}/exomem/:path`, product),
          ]),
      redirect("/exomem", `${origin}/`, company),
      redirect(`/exomem/:page(${pages})`, `${origin}/:page`, company),
      ...(appOrigin === COMPANY_ORIGIN
        ? []
        : [
            toAppOrigin(prefixedAppPage, appPageHome, company),
            toAppOrigin(otherPath, `${appOrigin}/exomem/:path`, company),
          ]),
    ],
    rewrites: [
      { source: "/", destination: "/exomem", has: product },
      ...Object.entries(PRODUCT_ICONS).map(([source, file]) => ({
        source,
        destination: `/evermatter/icons/${file}`,
        has: product,
      })),
      { source: `/:page(${pages})`, destination: "/exomem/:page", has: product },
      ...(appsAtRoot
        ? [{ source: appPage, destination: "/exomem/:page/:path*", has: product }]
        : []),
    ],
  };
}

/** Answers every address without a page with a 404 (src/app/exomem/not-found.tsx). */
const NOT_FOUND_PAGE = "/exomem/page-not-found";

/**
 * Where that page leads: Home, the product's main page and the source offer. It also stands on the
 * company's host, for a wrong address under /exomem, where a root form ("/home") would name the
 * company's page.
 */
export function notFoundLinks(env: Env = process.env) {
  const link = (page: string) => (productPagesAtRoot(env) ? productPageUrl(page, env) : page);
  return {
    home: link("/exomem/home"),
    main: link("/exomem"),
    source: link("/exomem/source"),
  };
}

/**
 * The rewrites that run once no route has matched: a wrong address under /exomem, and any on the
 * product site's own host, shows Evermatter's "page not found". The company site keeps its own.
 */
export function productNotFoundRewrites(env: Env = process.env): (Omit<Rewrite, "has"> & {
  has?: Has;
})[] {
  const origin = productSiteOrigin(env);
  return [
    { source: "/exomem/:path*", destination: NOT_FOUND_PAGE },
    ...(origin
      ? [
          {
            source: "/((?!api/|_next/|\\.well-known/).*)",
            destination: NOT_FOUND_PAGE,
            has: [{ type: "host" as const, value: hostPattern(new URL(origin).hostname) }],
          },
        ]
      : []),
  ];
}
