import { Readable } from "node:stream";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import {
  buildCloudProtectedResourceMetadata,
  cloudMediaDownloadLimit,
  cloudUploadSessionLimit,
  handleCloudDiscoveryRequest,
  handleCloudDownloadRequest,
  handleCloudImportRecipientRequest,
  handleCloudMcpRequest,
  handleCloudUploadRequest,
  handleCloudUploadSessionCreateRequest,
  handleCloudUploadSessionRequest,
  handleCloudUploadSessionSenderRequest,
} from "./cloud-handler";
import {
  CALL_SLOT_RETRY_AFTER,
  cloudCallCounts,
  cloudCallLimit,
  countCallRefusal,
  SERVER_PLACES,
  type GatewayServerSlot,
} from "./cloud-call-slots";
import {
  CLOUD_DISCOVERY_PATH,
  CLOUD_DOWNLOAD_PATH,
  CLOUD_UPLOAD_PATH,
  CLOUD_UPLOAD_SESSION_SENDER_PATH,
  CLOUD_UPLOAD_SESSIONS_PATH,
} from "./cloud-origin";
import { UPLOAD_PAGE, UPLOAD_PAGE_HEADERS, UPLOAD_PAGE_PATH } from "./cloud-upload-page";
import {
  UPLOAD_PAGE_STATUS_PATH,
  uploadPageTokenIn,
  type UploadPageRoute,
} from "./cloud-upload-page-contract";
import {
  handleUploadPageRead,
  handleUploadPageSend,
  uploadPageNotNow,
} from "./cloud-upload-page-routes";
import { CLOUD_IMPORT_RECIPIENT_PATH } from "../lib/exomem/cloud-import-contract";
import { FAVICON, FAVICON_HEADERS, FAVICON_PATH } from "./favicon";
import {
  OPENAI_APPS_CHALLENGE_PATH,
  openAiAppsChallengeResponse,
} from "../lib/openai/apps-challenge";
import { functionalHealthResponse } from "../lib/exomem-hosted/functional-health";
import {
  cloudIssuerPairingProblem,
  loadExomemCloudConfig,
  loadExomemCloudResource,
} from "../lib/exomem-hosted/cloud-config";
import { downloadTicketLifetimeSeconds } from "../lib/exomem-hosted/cloud-download-ticket";
import { assertCloudResourceList } from "../lib/exomem-hosted/cloud-resource-list";
import { parseExomemPublicBaseUrl, productSiteOrigin } from "../lib/exomem-hosted/public-origin";
import { appOrigins } from "../lib/exomem/product-site";

const CACHE_HEADERS = {
  "cache-control": "private, no-store, max-age=0",
  "x-vercel-enable-rewrite-caching": "0",
};
const REQUIRED_GATEWAY_ENV = [
  "DATABASE_URL",
  "EXOMEM_CONTROL_PLANE_KEY",
  "EXOMEM_PUBLIC_BASE_URL",
  "EXOMEM_GATEWAY_TRUSTED_INGRESS_SOURCE_HEADER",
  "EXOMEM_GATEWAY_TRUSTED_INGRESS_SOURCE_VALUE",
  // The gateway serves only the Cloud resource, so without these it would
  // report ready and answer every request with 404 or 503.
  "EXOMEM_CLOUD_MCP_URL",
  "EXOMEM_CLOUD_MCP_PATH",
  "EXOMEM_CLOUD_CELL_TOKEN_KEY",
] as const;

class InvalidNodeRequestError extends Error {}

export type GatewayServerOptions = {
  handleCloudMcp?: typeof handleCloudMcpRequest;
  handleCloudUpload?: typeof handleCloudUploadRequest;
  handleCloudUploadSessionCreate?: typeof handleCloudUploadSessionCreateRequest;
  handleCloudUploadSession?: typeof handleCloudUploadSessionRequest;
  handleCloudUploadSessionSender?: typeof handleCloudUploadSessionSenderRequest;
  handleUploadPageSend?: typeof handleUploadPageSend;
  handleUploadPageRead?: typeof handleUploadPageRead;
  handleCloudDownload?: typeof handleCloudDownloadRequest;
  handleCloudImportRecipient?: typeof handleCloudImportRecipientRequest;
  handleCloudDiscovery?: typeof handleCloudDiscoveryRequest;
  maxInflight?: number;
  downloadIdleMs?: number;
  downloadTotalMs?: number;
  mcpBodyMs?: number;
  requestBodyMs?: number;
  answeredSendMs?: number;
};

export function validateGatewayEnvironment(
  environment: Record<string, string | undefined> = process.env
): void {
  const missing = REQUIRED_GATEWAY_ENV.filter((name) => !environment[name]?.trim());
  if (missing.length)
    throw new Error(`Missing required gateway environment: ${missing.join(", ")}`);
  assertCloudResourceList(environment);
  // Set, the Home links in tool replies name the product site's Home, which serves in either
  // sign-in state; an MCP host under the product site also needs it for its issuer below.
  productSiteOrigin(environment);
  // An MCP host that pairs with no app origin would name the base's issuer, and moving that
  // connection's issuer later is a disconnect (move-cloud-to-evermatter-hosts D4).
  const base = parseExomemPublicBaseUrl(environment.EXOMEM_PUBLIC_BASE_URL);
  const pairing = cloudIssuerPairingProblem(
    loadExomemCloudResource(environment).acceptedResources,
    appOrigins(base, environment)
  );
  if (pairing) throw new Error(pairing);
}

type GatewayServerState = {
  draining: boolean;
  aborts: Set<AbortController>;
};

const gatewayStates = new WeakMap<Server, GatewayServerState>();

function responseHeaders(response: Response): Record<string, string> {
  return { ...Object.fromEntries(response.headers), ...CACHE_HEADERS };
}

function requestFromNode(request: IncomingMessage, signal: AbortSignal): Request {
  let url: URL;
  try {
    url = new URL(request.url ?? "/", `http://${request.headers.host ?? "gateway.invalid"}`);
  } catch {
    throw new InvalidNodeRequestError();
  }
  return new Request(url, {
    method: request.method,
    headers: request.headers as HeadersInit,
    body:
      request.method === "GET" || request.method === "HEAD" ? undefined : Readable.toWeb(request),
    duplex: "half",
    signal,
  } as RequestInit);
}

async function writeResponse(
  response: Response,
  target: ServerResponse,
  onHeadersWritten?: () => void
): Promise<void> {
  // The client may have gone while the handler waited, or its body deadline has already
  // answered it. Piping would then never settle and the caller would keep its slots.
  if (target.destroyed || target.headersSent) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  try {
    target.writeHead(response.status, responseHeaders(response));
    onHeadersWritten?.();
  } catch (error) {
    // Nobody will read this body, and its slot returns only when it ends.
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
  if (!response.body) {
    target.end();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const body = Readable.fromWeb(response.body as never);
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      body.removeListener("error", onError);
      target.removeListener("error", onError);
      target.removeListener("finish", onFinish);
      target.removeListener("close", onClose);
      if (error) reject(error);
      else resolve();
    };
    const onError = (error: Error) => settle(error);
    const onFinish = () => settle();
    const onClose = () => {
      body.destroy();
      settle();
    };
    body.once("error", onError);
    target.once("error", onError);
    target.once("finish", onFinish);
    target.once("close", onClose);
    body.pipe(target);
  });
}

// Node has one limit for the whole server and answers 408 at its end, which a browser may take as a
// reason to send the file of an upload link again. So that limit is above the hour that such a send
// has (cloud-upload-page-routes.ts), and each other request has its own.
const SERVER_REQUEST_TIMEOUT_MS = 3_660_000;
// How long the connection of an answered send stays open for its answer while its body is unfinished.
const ANSWERED_SEND_MS = 10_000;
// Node's own 300 s would cut a 100 MiB upload slower than about 2.8 Mbit/s. The edge's read timeout
// must be above both limits, so that the gateway's answer comes first.
const REQUEST_BODY_TIMEOUT_MS = 900_000;
// Ordinary MCP calls are well below the 1 MiB inspection limit. The gateway streams
// larger bodies, and files use the upload route. At about 70 kbit/s, 1 MiB takes 120 seconds.
const MCP_BODY_TIMEOUT_MS = 120_000;

/**
 * Answers 408 and closes the connection when the client has not finished sending its
 * request in time. The clock belongs here: only the HTTP parser knows that the whole
 * body has arrived, whatever the handler has read of it. `whenAnswered` runs instead when an
 * answer has gone out already. Closing the connection fires
 * the response's close event, which aborts the handler and its cell request.
 */
function limitRequestBody(
  request: IncomingMessage,
  response: ServerResponse,
  milliseconds: number,
  whenAnswered: () => void = () => undefined
): NodeJS.Timeout {
  return setTimeout(() => {
    if (request.complete) return;
    if (response.headersSent || response.destroyed) return whenAnswered();
    // Node ends no body whose request is already answered, so a handler that reads it would never stop
    // and would keep its place or its slot.
    response.once("close", () => request.destroy());
    response
      .writeHead(408, {
        ...CACHE_HEADERS,
        connection: "close",
        "content-type": "application/json",
      })
      .end(JSON.stringify({ error: "REQUEST_BODY_UNAVAILABLE" }));
  }, milliseconds);
}

/** What still runs on a connection for a request whose body is unfinished. */
const unfinishedBodies = new WeakMap<Socket, () => void>();

/**
 * Keeps a timer for an unfinished body only while its connection is open: a client that leaves would
 * otherwise hold the request in memory until the timer ends. A connection has one such timer and one
 * listener at most, because its next request proves that the body before it is complete. The function
 * that it returns stops the timer.
 */
function whileConnected(socket: Socket, start: () => NodeJS.Timeout): () => void {
  unfinishedBodies.get(socket)?.();
  if (socket.destroyed) return () => undefined;
  const timer = start().unref();
  const stop = () => {
    clearTimeout(timer);
    socket.removeListener("close", stop);
    if (unfinishedBodies.get(socket) === stop) unfinishedBodies.delete(socket);
  };
  unfinishedBodies.set(socket, stop);
  socket.once("close", stop);
  return stop;
}

/**
 * The limit that every request with a body has, whatever its route. It outlives the handler, because
 * an early answer leaves the body unfinished. The function that it returns lifts the limit.
 */
function limitEveryBody(
  request: IncomingMessage,
  response: ServerResponse,
  milliseconds: number
): () => void {
  const { "content-length": length, "transfer-encoding": encoding } = request.headers;
  if (encoding === undefined && !(Number(length) > 0)) return () => undefined;
  // A handler that gives up on the body takes the socket off the request, but leaves it open.
  const { socket } = request;
  const lift = whileConnected(socket, () =>
    limitRequestBody(request, response, milliseconds, () => socket.destroy())
  );
  const liftWhenComplete = () => {
    if (request.complete) lift();
  };
  request.once("close", liftWhenComplete);
  response.once("close", liftWhenComplete);
  return lift;
}

/** What a request of an upload link's page asks for, or null for every other request. */
function uploadPageRoute(path: string, request: IncomingMessage): UploadPageRoute | null {
  if (path === UPLOAD_PAGE_STATUS_PATH && request.method === "GET") return "read";
  const sends = path === CLOUD_UPLOAD_PATH && request.method === "POST";
  return sends && uploadPageTokenIn(request.headers.authorization ?? null) !== null ? "send" : null;
}

function boundedMilliseconds(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 3_600_000) {
    throw new Error(`${name} must be an integer from 1 to 3600000`);
  }
  return value;
}

export function createGatewayServer(options: GatewayServerOptions = {}): Server {
  const handleCloudMcp = options.handleCloudMcp ?? handleCloudMcpRequest;
  const handleCloudUpload = options.handleCloudUpload ?? handleCloudUploadRequest;
  const handleCloudUploadSessionCreate =
    options.handleCloudUploadSessionCreate ?? handleCloudUploadSessionCreateRequest;
  const handleCloudUploadSession =
    options.handleCloudUploadSession ?? handleCloudUploadSessionRequest;
  const handleCloudUploadSessionSender =
    options.handleCloudUploadSessionSender ?? handleCloudUploadSessionSenderRequest;
  const pageHandlers = {
    send: options.handleUploadPageSend ?? handleUploadPageSend,
    read: options.handleUploadPageRead ?? handleUploadPageRead,
  };
  const handleCloudDownload = options.handleCloudDownload ?? handleCloudDownloadRequest;
  const handleCloudImportRecipient =
    options.handleCloudImportRecipient ?? handleCloudImportRecipientRequest;
  const handleCloudDiscovery = options.handleCloudDiscovery ?? handleCloudDiscoveryRequest;
  // validateGatewayEnvironment requires this at startup; without it the
  // server answers only its probes.
  const cloudMcpPath = process.env.EXOMEM_CLOUD_MCP_PATH?.trim() || null;
  const cloudMetadataPath = cloudMcpPath
    ? `/.well-known/oauth-protected-resource${cloudMcpPath}`
    : null;
  const maxInflight = options.maxInflight ?? SERVER_PLACES;
  // All four settings fail at start, not on the first request that reads them.
  cloudCallLimit();
  cloudMediaDownloadLimit();
  cloudUploadSessionLimit();
  downloadTicketLifetimeSeconds();
  // A reader that stops reading would keep its slots, which the MCP route shares.
  const downloadIdleMs = boundedMilliseconds(
    options.downloadIdleMs ?? Number(process.env.EXOMEM_GATEWAY_DOWNLOAD_IDLE_MS ?? 60_000),
    "EXOMEM_GATEWAY_DOWNLOAD_IDLE_MS"
  );
  const downloadTotalMs = boundedMilliseconds(
    options.downloadTotalMs ?? Number(process.env.EXOMEM_GATEWAY_DOWNLOAD_TOTAL_MS ?? 900_000),
    "EXOMEM_GATEWAY_DOWNLOAD_TOTAL_MS"
  );
  const mcpBodyMs = boundedMilliseconds(options.mcpBodyMs ?? MCP_BODY_TIMEOUT_MS, "mcpBodyMs");
  const requestBodyMs = boundedMilliseconds(
    options.requestBodyMs ?? REQUEST_BODY_TIMEOUT_MS,
    "requestBodyMs"
  );
  const answeredSendMs = options.answeredSendMs ?? ANSWERED_SEND_MS;
  let inflight = 0;
  const state: GatewayServerState = { draining: false, aborts: new Set() };
  const server = createServer(async (request, response) => {
    let counted = false;
    // Given back once: when a pool counts the request, or when its work ends.
    const leavePlace: GatewayServerSlot["release"] = () => {
      if (!counted) return;
      counted = false;
      inflight -= 1;
    };
    let abort: AbortController | undefined;
    let downloadTotalTimer: NodeJS.Timeout | undefined;
    let bodyTimer: NodeJS.Timeout | undefined;
    let boundedDownload = false;
    let page: UploadPageRoute | null = null;
    const { socket } = request;
    const liftBodyLimit = limitEveryBody(request, response, requestBodyMs);
    try {
      const path = new URL(request.url ?? "/", "http://gateway.invalid").pathname;
      if (path === "/healthz/canary" && request.method === "GET") {
        await writeResponse(await functionalHealthResponse("memory"), response);
        return;
      }
      if (path === "/healthz") {
        response.writeHead(200, CACHE_HEADERS).end();
        return;
      }
      if (path === "/readyz") {
        // The platform publishes no route to this path, so an operator reads the counts here.
        response
          .writeHead(state.draining ? 503 : 200, {
            ...CACHE_HEADERS,
            "content-type": "application/json",
          })
          .end(JSON.stringify({ calls: cloudCallCounts() }));
        return;
      }
      if (path === FAVICON_PATH && (request.method === "GET" || request.method === "HEAD")) {
        response
          .writeHead(200, FAVICON_HEADERS)
          .end(request.method === "GET" ? FAVICON : undefined);
        return;
      }
      if (path === UPLOAD_PAGE_PATH && (request.method === "GET" || request.method === "HEAD")) {
        response
          .writeHead(200, UPLOAD_PAGE_HEADERS)
          .end(request.method === "GET" ? UPLOAD_PAGE : undefined);
        return;
      }
      if (
        path === OPENAI_APPS_CHALLENGE_PATH &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        await writeResponse(openAiAppsChallengeResponse(), response);
        return;
      }
      if (cloudMetadataPath && path === cloudMetadataPath) {
        if (request.method !== "GET") {
          response.writeHead(404, CACHE_HEADERS).end();
          return;
        }
        const body = JSON.stringify(
          buildCloudProtectedResourceMetadata(loadExomemCloudConfig(), request.headers.host)
        );
        response.writeHead(200, { ...CACHE_HEADERS, "content-type": "application/json" }).end(body);
        return;
      }
      // The token of an upload link goes a way of its own. Every answer there has the contract's form,
      // also when the server has no place or drains, because a page shows it to a person.
      page = cloudMcpPath ? uploadPageRoute(path, request) : null;
      // The upload and download handlers answer 404 themselves unless a cell is selected.
      const handle = page
        ? pageHandlers[page]
        : cloudMcpPath &&
            path === cloudMcpPath &&
            ["GET", "POST", "DELETE"].includes(request.method ?? "")
          ? handleCloudMcp
          : cloudMcpPath && path === CLOUD_UPLOAD_PATH && request.method === "POST"
            ? handleCloudUpload
            : // The session routes answer 404 themselves unless the flag is on.
              cloudMcpPath && path === CLOUD_UPLOAD_SESSIONS_PATH && request.method === "POST"
              ? handleCloudUploadSessionCreate
              : // The sender is a named route, so the session-id prefix below cannot take it.
                cloudMcpPath && path === CLOUD_UPLOAD_SESSION_SENDER_PATH
                ? handleCloudUploadSessionSender
                : cloudMcpPath && path.startsWith(`${CLOUD_UPLOAD_SESSIONS_PATH}/`)
                  ? handleCloudUploadSession
                  : cloudMcpPath && path === CLOUD_DOWNLOAD_PATH && request.method === "GET"
                    ? handleCloudDownload
                    : cloudMcpPath &&
                        path === CLOUD_IMPORT_RECIPIENT_PATH &&
                        request.method === "GET"
                      ? handleCloudImportRecipient
                      : // The discovery handler owns its 405.
                        cloudMcpPath && path === CLOUD_DISCOVERY_PATH
                        ? handleCloudDiscovery
                        : null;
      if (!handle) {
        response.writeHead(404, CACHE_HEADERS).end();
        return;
      }
      // A response without a socket waits behind another reply on its connection. It would hold slots
      // that it cannot use, and Node reports neither its end nor the client's.
      if (!response.socket) {
        if (page) {
          await writeResponse(uploadPageNotNow(page), response);
          return;
        }
        response.writeHead(503, CACHE_HEADERS).end();
        return;
      }
      if (state.draining || inflight >= maxInflight) {
        if (!state.draining) countCallRefusal("places");
        if (page) {
          await writeResponse(uploadPageNotNow(page), response);
          return;
        }
        response.writeHead(503, { ...CACHE_HEADERS, "retry-after": CALL_SLOT_RETRY_AFTER }).end();
        return;
      }
      inflight += 1;
      counted = true;
      const controller = new AbortController();
      abort = controller;
      state.aborts.add(controller);
      const cancel = () => controller.abort();
      if (handle === handleCloudDownload) {
        // Destroying the response runs the close path below, which releases both slots.
        boundedDownload = true;
        downloadTotalTimer = setTimeout(() => {
          controller.abort();
          response.destroy();
        }, downloadTotalMs);
      }
      request.once("aborted", cancel);
      response.once("close", cancel);
      // A send of an upload link ends itself after its own hour, and never with 408.
      if (page === "send") liftBodyLimit();
      if (handle === handleCloudMcp && request.method === "POST") {
        bodyTimer = limitRequestBody(request, response, mcpBodyMs);
      }
      // The idle bound starts at the headers, so a slow staging or hydration is
      // bounded by the total cap alone.
      await writeResponse(
        await handle(requestFromNode(request, controller.signal), {
          serverSlot: { release: leavePlace },
        }),
        response,
        () => {
          if (boundedDownload) response.setTimeout(downloadIdleMs, () => response.destroy());
        }
      );
    } catch (error) {
      // The client has left or already has its whole answer.
      if (response.writableEnded || response.destroyed) return;
      if (!response.headersSent && page)
        await writeResponse(uploadPageNotNow(page), response).catch(() => response.destroy());
      else if (!response.headersSent)
        response
          .writeHead(error instanceof InvalidNodeRequestError ? 400 : 503, CACHE_HEADERS)
          .end();
      else response.destroy();
    } finally {
      clearTimeout(downloadTotalTimer);
      clearTimeout(bodyTimer);
      if (boundedDownload) response.setTimeout(0);
      if (page === "send" && !request.complete) {
        whileConnected(socket, () =>
          setTimeout(() => {
            if (!request.complete) socket.destroy();
          }, answeredSendMs)
        );
      }
      leavePlace();
      if (abort) state.aborts.delete(abort);
    }
  });
  server.requestTimeout = SERVER_REQUEST_TIMEOUT_MS;
  gatewayStates.set(server, state);
  return server;
}

export async function drainGatewayServer(server: Server, timeoutMs = 25_000): Promise<void> {
  const state = gatewayStates.get(server);
  if (state) state.draining = true;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve();
    };
    const timeout = setTimeout(() => {
      for (const abort of state?.aborts ?? []) abort.abort();
      server.closeAllConnections();
      finish();
    }, timeoutMs);
    server.close(() => {
      finish();
    });
  });
}
