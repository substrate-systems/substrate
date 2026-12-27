import posthog from "posthog-js";
import { AnalyticsEvent, type AnalyticsEventName } from "./analytics-events";
import { stopAnalyticsInThisDocument } from "./exomem-hosted/privacy";

/**
 * Client-side product analytics.
 *
 * The event taxonomy lives in `./analytics-events` so server code can share it
 * without importing `posthog-js`. Every call here no-ops when PostHog was never
 * initialised (no key configured), so callers do not need to guard.
 */
export { AnalyticsEvent };
export type { AnalyticsEventName };

/**
 * Set by PostHogProvider once init has run. Tracked here rather than reading
 * posthog.__loaded so we depend on our own initialisation, not an SDK internal.
 */
let initialised = false;

export function markAnalyticsReady(): void {
  initialised = true;
}

/**
 * Ends analytics in this document for good. Nothing is captured and nothing leaves any more: also
 * not the events that wait in the SDK's queue, nor its event for the end of the page. Called before
 * the sign-in page shows (src/app/privacy-safe-analytics.tsx), and before the landing passes an
 * address on to it.
 *
 * `opt_out_capturing()` would not do: the browser remembers it for later visits, and the queue
 * still goes out. The SDK captures and sends only while `__loaded` is set, so that goes first: a
 * fault in the rest neither lets the queue out nor stops the sign-in. Vercel's script asks our filter
 * before each event, and the filters in privacy.ts now drop every one.
 */
export function switchAnalyticsOff(): void {
  stopAnalyticsInThisDocument();
  if (!initialised) return;
  initialised = false;
  posthog.__loaded = false;
  try {
    posthog.set_config({ autocapture: false, disable_external_dependency_loading: true });
  } catch (err) {
    console.error("[analytics] switch_off_failed", { error: String(err) });
  }
}

export function capture(event: AnalyticsEventName, properties?: Record<string, unknown>): void {
  if (!initialised) return;
  try {
    posthog.capture(event, properties);
  } catch (err) {
    // Analytics must never break the flow it is observing. The checkout path is
    // the case that matters: a throwing capture must not stop a purchase.
    console.error("[analytics] capture_failed", { event, error: String(err) });
  }
}

/**
 * The anonymous distinct_id, for threading an identity across a boundary the
 * SDK cannot follow — a Paddle checkout, or a redirect off-site.
 *
 * Returns null when the SDK is uninitialised or blocked. Every caller must treat
 * null as normal rather than exceptional: ad blockers skew hardest among Windows
 * power users, which is exactly the Endstate audience.
 */
export function currentDistinctId(): string | null {
  if (!initialised) return null;
  try {
    const id = posthog.get_distinct_id();
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * The Endstate installer format a /download URL resolves to.
 * Mirrors ALLOWED_FORMATS in src/app/api/download/route.ts — that route defaults
 * anything unrecognised to exe, so this reports what the user will actually get.
 */
export function downloadFormat(url: URL): "exe" | "msi" {
  return url.searchParams.get("format")?.toLowerCase() === "msi" ? "msi" : "exe";
}

/**
 * Whether a URL is the Endstate installer download.
 *
 * Deliberately an exact pathname match: /downloads/<cv>.pdf on /work and
 * /api/exomem/exports/:id/download are unrelated and must not be counted as
 * Endstate installs.
 */
export function isEndstateDownload(url: URL): boolean {
  return url.pathname === "/download";
}
