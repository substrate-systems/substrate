import type { NextConfig } from "next";
import { assertCloudResourceList } from "./src/lib/exomem-hosted/cloud-resource-list";
import { PRODUCT_APP_PAGES } from "./src/lib/exomem/product-pages";
import { productPagesAtRoot, productSiteRoutes } from "./src/lib/exomem/product-site";

// A bad accepted-resource list fails the build rather than narrowing what the Cloud accepts.
assertCloudResourceList(process.env);

const productSite = productSiteRoutes();

// Keep in sync with src/app/providers.tsx — the SDK posts to /ingest and these
// rewrites forward to whichever PostHog region is configured.
const POSTHOG_HOST = process.env.NEXT_PUBLIC_POSTHOG_HOST ?? "https://us.i.posthog.com";

/**
 * PostHog serves the SDK bundle and session assets from a sibling `-assets`
 * host (us.i.posthog.com -> us-assets.i.posthog.com). Derived rather than
 * hardcoded so switching regions only means changing the env var.
 */
function assetsHost(host: string): string {
  return host.replace(
    /^(https:\/\/)([a-z0-9-]+)\.i\.posthog\.com$/,
    (_match, scheme: string, region: string) => `${scheme}${region}-assets.i.posthog.com`
  );
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // PostHog's ingest endpoints are trailing-slash sensitive; Next's default
  // redirect would break the proxied requests.
  skipTrailingSlashRedirect: true,
  // Inlined into every bundle, so product links name the root form where the site serves it
  // (src/lib/exomem/product-href.ts).
  env: { EVERMATTER_PAGES_AT_ROOT: productPagesAtRoot() ? "1" : "" },
  // Exomem routes can read the tokens stylesheet at runtime (src/lib/exomem/design-tokens.ts),
  // which the bundler cannot see through an fs read. The globs cover any route that starts to:
  // the pages, and the API and cron routes that render Exomem emails.
  outputFileTracingIncludes: {
    "/exomem/**": ["./src/app/exomem/exomem-tokens.css"],
    "/evermatter/**": ["./src/app/exomem/exomem-tokens.css"],
    "/api/exomem/**": ["./src/app/exomem/exomem-tokens.css"],
    "/api/evermatter/**": ["./src/app/exomem/exomem-tokens.css"],
    "/api/cron/**": ["./src/app/exomem/exomem-tokens.css"],
  },
  async redirects() {
    return [
      ...productSite.redirects,
      // The app-directory review videos moved; links already sent to reviewers keep working.
      {
        source: "/exomem/:file(directory-review-[^/]+\\.mp4)",
        destination: "/evermatter/:file",
        permanent: true,
      },
    ];
  },
  async rewrites() {
    return {
      beforeFiles: productSite.rewrites,
      afterFiles: [
        // Pretty public URL for the Endstate installer. Served by the
        // /api/download route which 302s to the current artifact.
        { source: "/download", destination: "/api/download" },
        // OIDC Discovery 1.0 §3 / RFC 8414 §3 require the discovery doc to
        // live at `${issuer}/.well-known/openid-configuration`. The route
        // handlers live under /api/.well-known/* (Next App Router); this
        // rewrite makes the public URL match the issuer claim.
        { source: "/.well-known/:path*", destination: "/api/.well-known/:path*" },
        // Same-origin analytics ingest. Assets rule must precede the catch-all.
        {
          source: "/ingest/static/:path*",
          destination: `${assetsHost(POSTHOG_HOST)}/static/:path*`,
        },
        { source: "/ingest/:path*", destination: `${POSTHOG_HOST}/:path*` },
      ],
    };
  },
  async headers() {
    const privateHeaders = [
      { key: "Cache-Control", value: "private, no-store, max-age=0" },
      { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
      { key: "Referrer-Policy", value: "no-referrer" },
    ];
    // Consent, sign-in, Home and the other app pages show only as pages of their own, never inside
    // another page. X-Frame-Options says the same to a browser without frame-ancestors.
    const ownPageHeaders = [
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "X-Frame-Options", value: "DENY" },
    ];
    const appPage = `:page(${PRODUCT_APP_PAGES.join("|")})`;
    return [
      // In their route form and in the root form the product site serves them at.
      { source: `/exomem/${appPage}/:path*`, headers: ownPageHeaders },
      { source: `/${appPage}/:path*`, headers: ownPageHeaders },
      // The operator page in its route form and in the root form the product site serves it at.
      { source: "/exomem/operator", headers: privateHeaders },
      { source: "/operator", headers: privateHeaders },
      // Its subpages, such as the monthly update's approval page. `:path+` needs a segment, so no path matches twice.
      { source: "/exomem/operator/:path+", headers: privateHeaders },
      { source: "/operator/:path+", headers: privateHeaders },
      // The admin API serves under both prefixes; both get the private/noindex headers.
      { source: "/api/exomem/admin/:path*", headers: privateHeaders },
      { source: "/api/evermatter/admin/:path*", headers: privateHeaders },
    ];
  },
};

export default nextConfig;
