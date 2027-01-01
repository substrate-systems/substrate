/**
 * The two routes that an upload link's page uses: the send of one file, and the read of what became
 * of it (take-a-file-by-link D2-D5). server.ts brings every request here that carries a link's token.
 *
 * The one rule behind each answer: "not saved" is said only while no byte of the file went to the
 * cell, or by the cell itself. After a byte went there, the gateway knows nothing that the cell does
 * not say. Never log a pass, a link's secret or a file name.
 */
import contract from "../../contracts/upload-page-v1.json";
import { loadExomemCloudConfig } from "../lib/exomem-hosted/cloud-config";
import { findCloudOAuthLogin, type ActiveCloudOAuthLogin } from "../lib/exomem-hosted/cloud-oauth";
import { loggedOccurrence } from "../lib/exomem-hosted/logged-occurrence";
import { EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "../lib/exomem-hosted/rate-limit";
import {
  acquirePoolSlot,
  cellUploadHeaders,
  fetchUploadCell,
  forwardContentLength,
  idleBounded,
  MAX_CLOUD_UPLOAD_BODY_BYTES,
  readCellUploadAnswerBytes,
  refuseUnaddressableCell,
  refuseUploadWrite,
  type CloudGatewayDependencies,
  type ConcurrencyPool,
} from "./cloud-handler";
import { CLOUD_UPLOAD_TICKET_HEADER, cloudUploadEnabled } from "./cloud-origin";
import {
  splitUploadPageToken,
  uploadPageCellAnswer,
  uploadPageOwnAnswer,
  uploadPageTokenIn,
  type UploadPageRoute,
} from "./cloud-upload-page-contract";
import {
  openUploadPagePass,
  uploadPagePassDigest,
  uploadPagePassNames,
} from "./cloud-upload-page-pass";
import { setRenamed } from "./renamed-headers";

const MAX_SENDS = 64;
// Fewer than a customer has, so the holder of one link cannot stop the customer's other links.
const MAX_PASS_SENDS = 2;
const MAX_READS = 32;
const READ_MS = 60_000;

// A send may hold its place for an hour, so sends and reads count apart from calls and sessions.
const sends: ConcurrencyPool = { active: 0, byIdentity: new Map() };
const reads: ConcurrencyPool = { active: 0, byIdentity: new Map() };
/** The same sends, counted by the digest of their pass. */
const sendsByPass: ConcurrencyPool = { active: 0, byIdentity: new Map() };
/** The cell of each tenant that has sends running, for the log line about full places. */
const sendingCells = new Map<string, string>();
let sendsRefusedWhenFull = 0;

export type UploadPageTimes = { idleMs: number; longestMs: number; readMs: number };
const TIMES: UploadPageTimes = {
  idleMs: contract.times_seconds.send_without_a_byte * 1000,
  longestMs: contract.times_seconds.longest_send * 1000,
  readMs: READ_MS,
};

export type UploadPageDependencies = CloudGatewayDependencies & {
  /** The time limits; a test injects short ones. */
  uploadPageTimes?: Partial<UploadPageTimes>;
};

/** Test-only: clears the module-level state between tests. */
export function resetUploadPageRoutesForTests(): void {
  for (const pool of [sends, reads, sendsByPass]) {
    pool.active = 0;
    pool.byIdentity.clear();
  }
  sendingCells.clear();
  sendsRefusedWhenFull = 0;
}

/** What the gateway says when it cannot serve the request now and no byte went to a cell. */
export function uploadPageNotNow(on: UploadPageRoute): Response {
  return uploadPageOwnAnswer(on === "send" ? "busy" : "unknown", on);
}

export function handleUploadPageSend(
  request: Request,
  dependencies: UploadPageDependencies = {}
): Promise<Response> {
  const startedAt = Date.now();
  return serve(request, "send", dependencies, (login, headers) =>
    relaySend(request, login, headers, startedAt, dependencies)
  );
}

export function handleUploadPageRead(
  request: Request,
  dependencies: UploadPageDependencies = {}
): Promise<Response> {
  const { readMs } = { ...TIMES, ...dependencies.uploadPageTimes };
  return serve(request, "read", dependencies, async (login, headers) => {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(readMs)]);
    const init = { method: "GET", headers, signal };
    const answer = await cellAnswer("read", () =>
      fetchUploadCell(login, contract.routes.status.path, init, dependencies)
    );
    return answer ?? uploadPageNotNow("read");
  });
}

/** D3: everything that is settled before the cell is asked, in the contract's order. */
async function serve(
  request: Request,
  on: UploadPageRoute,
  dependencies: UploadPageDependencies,
  relay: (login: ActiveCloudOAuthLogin, headers: Headers) => Promise<Response>
): Promise<Response> {
  let release: (() => void) | null = null;
  try {
    const config = dependencies.config ?? loadExomemCloudConfig();
    const key = config.artifactSigningKey;
    const ended = () => uploadPageOwnAnswer("ended", on);

    // No selector header is refused here: none of the caller's headers chooses the cell or reaches it.
    const bearer = uploadPageTokenIn(request.headers.get("authorization"));
    const token = bearer === null ? null : splitUploadPageToken(bearer);
    const pass = token && key ? openUploadPagePass(token.pass, key) : null;
    if (!token || !key || !pass) return ended();
    const login = await (dependencies.findLogin ?? findCloudOAuthLogin)(
      { familyId: pass.familyId, grantId: pass.grantId },
      config.acceptedResources
    );
    if (!login || !uploadPagePassNames(pass, login)) return ended();
    if (!cloudUploadEnabled(config, login.cellId)) return ended();

    const declared = Number(request.headers.get("content-length") ?? 0);
    if (on === "send" && !(declared <= MAX_CLOUD_UPLOAD_BODY_BYTES)) {
      return uploadPageOwnAnswer("too_large", on);
    }
    // By the pass and not by the whole token: a caller can invent secrets, but no pass.
    const passDigest = uploadPagePassDigest(token.pass);
    const takeRateLimit = dependencies.takeRateLimit ?? takeExomemRateLimit;
    if (!(await takeRateLimit(EXOMEM_RATE_LIMITS.uploadPagePass, passDigest))) {
      return uploadPageNotNow(on);
    }
    if (!(await takeRateLimit(EXOMEM_RATE_LIMITS.uploadPageLogin, login.familyId))) {
      return uploadPageNotNow(on);
    }
    // A cell that takes no write now can still say what became of a file.
    if (on === "send" ? refuseUploadWrite(login) : refuseUnaddressableCell(login)) {
      return uploadPageNotNow(on);
    }
    release =
      on === "send"
        ? takeSendPlace(login, passDigest)
        : acquirePoolSlot(login.tenantId, reads, MAX_READS);
    if (!release) return uploadPageNotNow(on);
    // This request's own pool counts it from here, so it gives back its place in the server.
    dependencies.serverSlot?.release();

    const purpose = on === "send" ? "upload" : "upload-page-status";
    const headers = await cellUploadHeaders(login, key, config, {
      purpose,
      ticket: token.cellToken,
    });
    setRenamed(headers, CLOUD_UPLOAD_TICKET_HEADER, token.cellToken);
    return await relay(login, headers);
  } catch (error) {
    // `relay` catches what happens after the first byte, so nothing of the file went out here.
    const code = (error as { code?: unknown } | null)?.code;
    console.warn({
      event: "exomem_cloud_gateway_upload_page_failed",
      on,
      code: typeof code === "string" ? code : null,
    });
    return uploadPageNotNow(on);
  } finally {
    release?.();
  }
}

/** One of the places for sends. A refusal because all are taken logs the cells with two or more. */
function takeSendPlace(login: ActiveCloudOAuthLogin, passDigest: string): (() => void) | null {
  const { tenantId, cellId } = login;
  const release = acquirePoolSlot(tenantId, sends, MAX_SENDS);
  if (!release) {
    if (sends.active >= MAX_SENDS && loggedOccurrence(++sendsRefusedWhenFull)) {
      console.warn({
        event: "exomem_cloud_gateway_upload_page_sends_full",
        count: sendsRefusedWhenFull,
        cells: [...sendingCells]
          .filter(([tenant]) => (sends.byIdentity.get(tenant) ?? 0) >= MAX_PASS_SENDS)
          .map(([, cell]) => cell),
      });
    }
    return null;
  }
  const releasePass = acquirePoolSlot(passDigest, sendsByPass, MAX_SENDS, MAX_PASS_SENDS);
  if (!releasePass) {
    release();
    return null;
  }
  sendingCells.set(tenantId, cellId);
  return () => {
    release();
    releasePass();
    if (!sends.byIdentity.has(tenantId)) sendingCells.delete(tenantId);
  };
}

/** D4 and D5: the file goes to the cell, and the cell's answer or the lack of one comes back. */
async function relaySend(
  request: Request,
  login: ActiveCloudOAuthLogin,
  headers: Headers,
  startedAt: number,
  dependencies: UploadPageDependencies
): Promise<Response> {
  const times = { ...TIMES, ...dependencies.uploadPageTimes };
  const body = request.body && sentBody(request.body);
  const contentType = request.headers.get("content-type");
  if (contentType !== null) headers.set("content-type", contentType);
  forwardContentLength(request, headers);
  const hour = new AbortController();
  const timer = setTimeout(
    () => {
      // Once the whole file has arrived, only the time for a cell's answer counts.
      if (body && !body.complete()) hour.abort();
    },
    Math.max(0, times.longestMs - (Date.now() - startedAt))
  );
  try {
    const answer = await cellAnswer("send", () =>
      fetchUploadCell(
        login,
        contract.routes.send.path,
        {
          method: "POST",
          headers,
          body: body ? idleBounded(body.stream, times.idleMs).body : undefined,
          signal: AbortSignal.any([request.signal, hour.signal]),
        },
        dependencies
      )
    );
    if (answer) return answer;
    return body?.relayed() ? uploadPageOwnAnswer("unknown", "send") : uploadPageNotNow("send");
  } finally {
    clearTimeout(timer);
  }
}

/** The cell's answer as the contract allows it, or null when it gave none that can be read. */
async function cellAnswer(
  on: UploadPageRoute,
  ask: () => Promise<Response>
): Promise<Response | null> {
  try {
    const upstream = await ask();
    const answer = await readCellUploadAnswerBytes(upstream);
    return (
      answer &&
      uploadPageCellAnswer(on, upstream.status, answer.bytes, upstream.headers.get("retry-after"))
    );
  } catch {
    return null;
  }
}

/** The body of a send, which reads nothing ahead: a byte that was read is a byte for the cell. */
function sentBody(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  let relayed = false;
  let complete = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          complete = true;
          controller.close();
          return;
        }
        if (value.byteLength) relayed = true;
        controller.enqueue(value);
      },
      // The caller's own body rejects this when they disconnect, and nobody waits for the answer.
      cancel: (reason) => reader.cancel(reason).catch(() => undefined),
    },
    { highWaterMark: 0 }
  );
  return { stream, relayed: () => relayed, complete: () => complete };
}
