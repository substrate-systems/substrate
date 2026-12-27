/**
 * Same-origin address of the analytics service. posthog-js posts to /ingest (src/app/providers.tsx)
 * and this route passes each request on to the configured PostHog region.
 *
 * The paths, methods and header lists below are those posthog-js 1.396.6 uses. Compare them with
 * the package's `endpointFor` and `loadExternalDependency` calls when it is upgraded: a path that
 * is not listed answers 404.
 */

// Keep in sync with ui_host in src/app/providers.tsx.
const POSTHOG_HOST = process.env.NEXT_PUBLIC_POSTHOG_HOST ?? "https://us.i.posthog.com";

/**
 * PostHog serves its scripts and the project's remote config from a sibling `-assets` host
 * (us.i.posthog.com -> us-assets.i.posthog.com). Derived rather than hardcoded so switching
 * regions only means changing the env var.
 */
const ASSETS_HOST = POSTHOG_HOST.replace(
  /^(https:\/\/)([a-z0-9-]+)\.i\.posthog\.com$/,
  "$1$2-assets.i.posthog.com"
);

/** Scripts and remote config: plain names only, so a path cannot climb out of its folder. */
const ASSET_PATH = /^\/(?:static|array)(?:\/\w[\w.-]*)+$/;

/**
 * API paths by method, in the form the service expects. The trailing slash matters there, and a
 * platform may strip it from the request before this route sees it.
 */
const API_PATHS: Record<string, readonly string[]> = {
  // Events (two addresses: the SDK's default and the one remote config selects), session
  // recording, feature flags and logs.
  POST: ["/e/", "/i/v0/e/", "/s/", "/flags/", "/i/v1/logs"],
  GET: [
    "/api/surveys/",
    "/api/early_access_features/",
    "/api/product_tours/",
    "/api/web_experiments/",
  ],
};

// x-forwarded-for carries the visitor's address, from which PostHog derives the location; Vercel
// sets it itself. The conditional headers let a browser revalidate a cached script.
const REQUEST_HEADERS = [
  "accept",
  "content-type",
  "user-agent",
  "x-forwarded-for",
  "if-none-match",
  "if-modified-since",
];

// fetch decodes the reply, so its content-encoding and content-length no longer describe the body.
const RESPONSE_HEADERS = [
  "age",
  "cache-control",
  "content-type",
  "etag",
  "expires",
  "last-modified",
  "retry-after",
  "vary",
];

// PostHog takes events up to 1 MB; a Vercel Function takes a body up to 4.5 MB.
const MAX_BODY_BYTES = 4 * 1024 * 1024;
// The longest wait the SDK sets on its own requests.
const UPSTREAM_TIMEOUT_MS = 10_000;

export const dynamic = "force-dynamic";
// Bounds the whole exchange, the reply's body included.
export const maxDuration = 30;

function upstreamAddress(method: string, path: string): string | null {
  if (method === "GET" && ASSET_PATH.test(path)) return ASSETS_HOST + path;
  const bare = path.replace(/\/$/, "");
  const known = API_PATHS[method]?.find((candidate) => candidate.replace(/\/$/, "") === bare);
  return known ? POSTHOG_HOST + known : null;
}

function pick(from: Headers, names: readonly string[]): Headers {
  const picked = new Headers();
  for (const name of names) {
    const value = from.get(name);
    if (value !== null) picked.set(name, value);
  }
  return picked;
}

/** The body's exact bytes, or null once it passes the limit. */
async function readBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return null;
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader?.cancel();
      return null;
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

function empty(status: number): Response {
  return new Response(null, { status });
}

async function forward(request: Request): Promise<Response> {
  const { pathname, search } = new URL(request.url);
  const address = upstreamAddress(request.method, pathname.replace(/^\/ingest/, ""));
  if (!address) return empty(404);

  const body = request.method === "POST" ? await readBody(request) : undefined;
  if (body === null) return empty(413);

  // The timer covers the wait for the reply's headers; its body then streams through.
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(), UPSTREAM_TIMEOUT_MS);
  let reply: Response;
  try {
    reply = await fetch(address + search, {
      method: request.method,
      headers: pick(request.headers, REQUEST_HEADERS),
      body,
      redirect: "manual",
      signal: waiting.signal,
    });
  } catch {
    // The SDK sends an event again after a 5xx.
    return empty(waiting.signal.aborted ? 504 : 502);
  } finally {
    clearTimeout(timer);
  }

  // None of these addresses redirects; a redirect is never followed or passed on.
  if (reply.status >= 300 && reply.status < 400 && reply.status !== 304) {
    await reply.body?.cancel();
    return empty(502);
  }
  return new Response(reply.body, {
    status: reply.status,
    headers: pick(reply.headers, RESPONSE_HEADERS),
  });
}

// Every method is exported so that an unlisted one answers 404 like an unlisted path.
export {
  forward as GET,
  forward as POST,
  forward as HEAD,
  forward as PUT,
  forward as PATCH,
  forward as DELETE,
  forward as OPTIONS,
};
