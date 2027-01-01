import { isProductAppRootPath } from "@/lib/exomem/product-pages";

type VercelAnalyticsEvent = {
  url: string;
};

type PostHogCapture = {
  properties?: Record<string, unknown>;
};

/**
 * Authenticated Exomem surfaces. Analytics must not mount, and no capture may
 * escape, on any of these.
 *
 * Every authenticated Exomem route belongs here. The coverage test finds them
 * by page metadata that sets `referrer: "no-referrer"`. `/exomem/adopt` was added when the Adoption Studio shipped but not listed, so
 * pageviews carrying `$current_url` escaped from an authenticated surface until
 * this was corrected; `private-route-coverage.test.ts` now pins the two lists
 * together so a new private route cannot be added without also being excluded here.
 *
 * `/exomem/account`, `/exomem/billing`, `/exomem/export` and `/exomem/restore`
 * are deliberately listed ahead of the routes existing — excluding a path that
 * never ships costs nothing, while shipping one that is not excluded leaks.
 */
const PRIVATE_EXOMEM_PATHS = [
  "/exomem/invite",
  "/exomem/authorize",
  "/exomem/setup",
  "/exomem/sign-in",
  "/exomem/home",
  "/exomem/access-log",
  "/exomem/viewer",
  "/exomem/adopt",
  "/exomem/operator",
  "/exomem/account",
  "/exomem/billing",
  "/exomem/export",
  "/exomem/restore",
  "/exomem/delete",
  "/exomem/email-change",
  "/exomem/unsubscribe",
  // The reset's cancel page takes the typed account email.
  "/exomem/reset",
] as const;

/** Exposed so the coverage test can compare against the routes on disk. */
export const privateExomemPaths: readonly string[] = PRIVATE_EXOMEM_PATHS;

/**
 * Authenticated surfaces outside the Exomem namespace that render a secret or an
 * identifier as page text.
 *
 * These are deliberately *not* added to `PRIVATE_EXOMEM_PATHS`. Analytics stays
 * on here. The filters below reduce the claim page's address to its route, the
 * deliberate events these pages fire are audited to carry no secret, and the
 * claim page's handoff events are the only measurement of whether that flow
 * works at all. What is turned off is `autocapture`, which records `$el_text`
 * for clicked elements and is the one mechanism that could lift a rendered
 * value without anyone choosing to send it.
 *
 * - `/endstate/claim/*` renders a live claim token (a credential).
 * - `/account` renders the account holder's email address.
 *
 * Note on copy capture: posthog-js only captures cut/copied text when
 * `autocapture.capture_copied_text` is explicitly true. It is not set, so the
 * claim token is not captured on copy — which matters, because copying it is the
 * page's entire purpose. Turning autocapture off here also removes that as a
 * future footgun.
 */
const SENSITIVE_TEXT_PATHS = ["/account", "/endstate/claim"] as const;

export const sensitiveTextPaths: readonly string[] = SENSITIVE_TEXT_PATHS;

/**
 * `autocapture.url_ignorelist` entries for the surfaces above.
 *
 * Anchored on the path and tolerant of a trailing segment, query or hash, so
 * `/endstate/claim/<token>` and `/account?x=1` both match. Regexes rather than
 * plain strings because posthog-js treats string entries as substring matches
 * against the whole URL, which would be looser than intended.
 *
 * Deliberately does not set `css_selector_ignorelist`: supplying one replaces
 * posthog-js's defaults (`.ph-no-autocapture`, `[data-ph-no-autocapture]`)
 * wholesale, which would quietly remove protection elsewhere.
 */
export const autocaptureUrlIgnorelist: RegExp[] = SENSITIVE_TEXT_PATHS.map((path) => {
  // posthog-js tests these against the whole URL, so `^` cannot anchor them.
  // Anchoring on the `//host` boundary instead keeps `/foo/account` from
  // matching `/account`, while the trailing class stops `/accounts` matching.
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\/\\/[^\\/]+${escaped}(?:[/?#]|$)`);
});

/** True when a URL renders secret or identifying text and must not be autocaptured. */
export function isSensitiveTextPath(value: string): boolean {
  const path = pathname(value);
  if (!path) return false;
  return SENSITIVE_TEXT_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** Decoded: `/exomem/sign%2Din` finds no page today, and must have no analytics if it ever does. */
function pathname(value: string): string | null {
  let path: string;
  try {
    path = new URL(value, "https://privacy.invalid").pathname;
  } catch {
    return null;
  }
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function isListedPrivatePath(path: string): boolean {
  return PRIVATE_EXOMEM_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * The product site serves the app pages at its root (`/home` for `/exomem/home`), so a root
 * path that names an app page is private when its /exomem route is. This holds on every host:
 * the company site has no page at those paths, and the check needs no host to run on the server.
 */
export function isPrivateExomemPath(value: string): boolean {
  const path = pathname(value);
  if (!path) return false;
  return (
    isListedPrivatePath(path) ||
    (isProductAppRootPath(path) && isListedPrivatePath(`/exomem${path}`))
  );
}

/** Set once analytics has stopped in this document. Only the browser ever sets it. */
let analyticsStopped = false;

/** One way: nothing starts analytics again before the next document. */
export function stopAnalyticsInThisDocument(): void {
  analyticsStopped = true;
}

export function shouldMountAnalytics(value: string | null): boolean {
  return !analyticsStopped && value !== null && !isPrivateExomemPath(value);
}

/**
 * The sign-in page with its steps: the one private page that the public pages change into without
 * a new document, because the change is one movement. Analytics stops there for as long as the
 * document lives (`switchAnalyticsOff` in src/lib/analytics.ts), also after a way back.
 */
export function isSignInPath(value: string | null): boolean {
  // The server answers the address with a slash at its end too.
  const path = value === null ? null : pathname(value)?.replace(/\/$/, "");
  return path === "/exomem/sign-in" || path === "/sign-in";
}

/**
 * Every other private page gets a document of its own, in which analytics never ran; also when a
 * person comes to it from the sign-in page of a document that had analytics.
 */
export function shouldReloadAnalyticsDocument(
  analyticsMounted: boolean,
  value: string | null
): boolean {
  return analyticsMounted && value !== null && isPrivateExomemPath(value) && !isSignInPath(value);
}

/** The segment that differs per visit. The SDK copies the page's address into many properties. */
const CLAIM_PAGE = /(\/endstate\/claim\/)[^/?#\s"'<>,]+/g;

/** The value with every claim page address reduced to its route, or the same value when it has none. */
function withClaimRoute<T>(value: T): T {
  if (typeof value === "string") return value.replace(CLAIM_PAGE, "$1[token]") as T;
  if (Array.isArray(value)) {
    const items = value.map(withClaimRoute);
    return items.some((item, index) => item !== value[index]) ? (items as T) : value;
  }
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  // A heatmap event keys its data by address.
  let changed = false;
  const entries = Object.entries(value).map(([key, item]) => {
    const entry = [withClaimRoute(key), withClaimRoute(item)] as const;
    changed ||= entry[0] !== key || entry[1] !== item;
    return entry;
  });
  return changed ? (Object.fromEntries(entries) as T) : value;
}

export function filterVercelAnalyticsEvent<T extends VercelAnalyticsEvent>(event: T): T | null {
  return analyticsStopped || isPrivateExomemPath(event.url) ? null : withClaimRoute(event);
}

export function filterPostHogCapture<T extends PostHogCapture>(
  capture: T | null,
  currentUrl: string
): T | null {
  if (!capture || analyticsStopped || isPrivateExomemPath(currentUrl)) return null;
  const eventUrl = capture.properties?.$current_url;
  return typeof eventUrl === "string" && isPrivateExomemPath(eventUrl)
    ? null
    : withClaimRoute(capture);
}
