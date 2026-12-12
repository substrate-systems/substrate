import { isProductRootPath } from "./product-pages";

/**
 * The address a link or a navigation names for a product page, from its route path under /exomem
 * (with any query or fragment). Where the product site serves every product page at its root, it
 * is the root form ("/docs", "/home"), so no person sees the route prefix. Anywhere else the
 * route path serves as is.
 *
 * `EVERMATTER_PAGES_AT_ROOT` is set by next.config.ts from the site settings at build time and
 * inlined into every bundle, so a server render and its hydration name the same address. The
 * request host cannot decide it: reading it would make every static product page dynamic.
 */
export function productHref(
  routePath: string,
  atRoot: boolean = process.env.EVERMATTER_PAGES_AT_ROOT === "1"
): string {
  if (!atRoot) return routePath;
  const end = [routePath.indexOf("?"), routePath.indexOf("#")]
    .filter((index) => index >= 0)
    .reduce((first, index) => Math.min(first, index), routePath.length);
  const path = routePath.slice(0, end);
  const suffix = routePath.slice(end);
  if (path === "/exomem") return `/${suffix}`;
  const rest = path.slice("/exomem".length);
  return path.startsWith("/exomem/") && isProductRootPath(rest) ? `${rest}${suffix}` : routePath;
}
