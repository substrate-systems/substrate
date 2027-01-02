/** Private, exact-handle download authority; never changes public tool arguments. */
import { createHash, randomUUID, sign, type KeyObject } from "node:crypto";
import { SOUNDIIZ } from "../lib/exomem/cloud-source-connection-contract";
import type { ExomemCloudConfig } from "../lib/exomem-hosted/cloud-config";

/** The one prepared-body cap: artifact inspection, transfer tools and the gateway hold (D5) share it. */
export const MAX_PREPARED_BODY_BYTES = 1024 * 1024;
const BODY_READ_MS = 5000;
// Node stops reading a connection when this much of a body waits unread, and then does not see the
// client leave either. It reads on when the body is read, and sees the end a few turns of the event
// loop after the last byte.
const UNREAD_BODY_BYTES = 64 * 1024;
const TURNS_TO_SEE_THE_CLIENT_LEAVE = 10;
/**
 * The tools whose calls carry file handles, and what one grant allows them (also told to clients).
 * The grant's `op` is the called tool's name, and the cell accepts only these two (cells from
 * 0.171.0 renamed `capture_source` and `preserve_artifacts` to them).
 */
export const CLOUD_ARTIFACT_TOOLS = ["save_source", "save_evidence"] as const;
export const CLOUD_ARTIFACT_MAX_FILES = 8;
export const CLOUD_ARTIFACT_MAX_BYTES = 100 * 1024 * 1024;
/** The broker's audience claim, shared by every grant the gateway signs. */
const GRANT_AUDIENCE = "exomem-artifact-broker";
/**
 * `acquire` asks the broker to fetch one link for `save_source(title, url)`. It is not a tool
 * name, so a call to a tool called "acquire" never earns it. A fetch may queue in the cell's
 * lane, so the window is 15 minutes, against 60 seconds for a file grant.
 */
const CLOUD_ACQUIRE_OPERATION = "acquire";
const CLOUD_ACQUIRE_MAX_BYTES = 200 * 1024 * 1024;
const CLOUD_ACQUIRE_WINDOW_SECONDS = 15 * 60;
// One bound for every URL the gateway reads from a call: a file's download_url and the acquire
// url. The acquire grant carries only the url's hash, so this bound is not a header-size limit.
const URL_MAX_CHARS = 8192;
const OPERATIONS: ReadonlySet<string> = new Set(CLOUD_ARTIFACT_TOOLS);
/** `deliver_list` asks the broker to hand one list to a provider. It is no tool name, as `acquire` is none. */
const CLOUD_LIST_OPERATION = "deliver_list";
const CLOUD_LIST_WINDOW_SECONDS = 60;

/** Whether the gateway signs artifact grants for this cell. */
export function cloudArtifactTransportEnabled(config: ExomemCloudConfig, cellId: string): boolean {
  return Boolean(
    config.artifactSigningKey && (config.artifactAllCells || config.artifactCells?.has(cellId))
  );
}

export class CloudArtifactBodyError extends Error {
  constructor(readonly status: number) {
    super("Cloud request body unavailable");
  }
}

/** Inspect bounded bytes for authority, preserving the existing stream on an inspection miss. */
export async function readCloudArtifactBody(request: Request): Promise<{
  body: BodyInit | null;
  inspected?: Uint8Array;
}> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_PREPARED_BODY_BYTES)) {
    return { body: request.body };
  }
  if (!request.body) return { body: null, inspected: new Uint8Array() };
  const reader = request.body.getReader();
  let expired = false;
  let waiting:
    | {
        resolve: (value: ReadableStreamReadResult<Uint8Array> | null) => void;
        reject: (reason: unknown) => void;
      }
    | undefined;
  // One replaceable waiter: racing each chunk against shared unresolved promises
  // would retain two promise handlers per chunk until inspection ends.
  const timer = setTimeout(() => {
    expired = true;
    waiting?.resolve(null);
  }, BODY_READ_MS);
  const abort = () => waiting?.reject(new CloudArtifactBodyError(408));
  request.signal.addEventListener("abort", abort, { once: true });
  // A fixed buffer bounds allocation even when a sender emits millions of tiny chunks. A
  // declared length sizes it, so a small call does not take the whole cap; a body that
  // outgrows its declaration streams on, as one over the cap does. allocUnsafeSlow keeps
  // a small buffer off Node's shared pool slab.
  const buffer = Buffer.allocUnsafeSlow(length === null ? MAX_PREPARED_BODY_BYTES : Number(length));
  let bytes = 0;
  function replay(
    pending: Promise<ReadableStreamReadResult<Uint8Array>>
  ): ReadableStream<Uint8Array> {
    let prefix = bytes ? buffer.subarray(0, bytes) : undefined;
    let next: Promise<ReadableStreamReadResult<Uint8Array>> | undefined = pending;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (prefix) {
          controller.enqueue(prefix);
          prefix = undefined;
          return;
        }
        try {
          const result = await (next ?? reader.read());
          next = undefined;
          if (result.done) {
            reader.releaseLock();
            controller.close();
          } else controller.enqueue(result.value);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel(reason) {
        return reader.cancel(reason).catch(() => undefined);
      },
    });
  }
  try {
    while (true) {
      const pending = reader.read();
      const result = await new Promise<ReadableStreamReadResult<Uint8Array> | null>(
        (resolve, reject) => {
          waiting = { resolve, reject };
          pending.then(resolve, reject);
          if (request.signal.aborted) abort();
          else if (expired) resolve(null);
        }
      );
      waiting = undefined;
      if (result === null) return { body: replay(pending) };
      const { done, value } = result;
      if (done) break;
      if (bytes + value.byteLength > buffer.length)
        return { body: replay(Promise.resolve(result)) };
      buffer.set(value, bytes);
      bytes += value.byteLength;
    }
    reader.releaseLock();
    if (bytes >= UNREAD_BODY_BYTES) {
      for (let turn = 0; turn < TURNS_TO_SEE_THE_CLIENT_LEAVE; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        if (request.signal.aborted) throw new CloudArtifactBodyError(408);
      }
    }
    const inspected = buffer.subarray(0, bytes);
    return { body: inspected as BodyInit, inspected };
  } catch {
    // A disconnected/hostile sender cannot keep the authenticated slot occupied.
    void reader.cancel().catch(() => undefined);
    throw new CloudArtifactBodyError(408);
  } finally {
    clearTimeout(timer);
    waiting = undefined;
    request.signal.removeEventListener("abort", abort);
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validString(value: unknown, maxChars: number): value is string {
  return (
    typeof value === "string" && [...value].length <= maxChars && !/[\uD800-\uDFFF]/u.test(value)
  );
}

/** Strip what Python's `str.strip()` strips, as the cell's own schema does. */
function stripLikeCell(value: string): string {
  return value.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, "");
}

function descriptorDigest(file: unknown): string | null {
  if (!object(file)) return null;
  // Existing cell schema/custody strips Python Unicode whitespace from file IDs.
  // Unknown descriptor keys are discarded by that schema; authorize only consumed fields.
  const fileId = typeof file.file_id === "string" ? stripLikeCell(file.file_id) : null;
  if (!validString(fileId, 256) || !fileId) return null;
  if (!validString(file.download_url, URL_MAX_CHARS) || !file.download_url) return null;
  if (file.mime_type != null && !validString(file.mime_type, 255)) return null;
  if (
    file.file_name != null &&
    (!validString(file.file_name, 1024) || Buffer.byteLength(file.file_name, "utf8") > 1024)
  )
    return null;
  const descriptor = [fileId, file.download_url, file.mime_type ?? null, file.file_name ?? null];
  return createHash("sha256").update(JSON.stringify(descriptor), "utf8").digest("hex");
}

function signGrant(claims: Record<string, unknown>, key: KeyObject): string {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const unsigned = `${header}.${payload}`;
  return `${unsigned}.${sign(null, Buffer.from(unsigned), key).toString("base64url")}`;
}

/**
 * Whether the arguments are `save_source(title, url)` and nothing that stores bytes: `url`
 * present, `content` absent or blank (the cell's own "content is empty"), `files` absent or an
 * empty list, and `options` absent or empty. A null counts as absent, as it does once the cell
 * reads it.
 */
function asksToFetchLink(args: Record<string, unknown>): boolean {
  const absent = (value: unknown) => value === undefined || value === null;
  const blankContent =
    absent(args.content) ||
    (typeof args.content === "string" && stripLikeCell(args.content) === "");
  const emptyOptions =
    absent(args.options) || (object(args.options) && Object.keys(args.options).length === 0);
  const noFiles = absent(args.files) || (Array.isArray(args.files) && args.files.length === 0);
  return !absent(args.url) && blankContent && noFiles && emptyOptions;
}

export type CloudToolCall = { id: unknown; tool: string; args: Record<string, unknown> };

/** The id, tool name and arguments of a `tools/call`; null for any other message. */
export function cloudToolCall(body: Uint8Array): CloudToolCall | null {
  let call: unknown;
  try {
    call = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return null;
  }
  if (!object(call) || call.method !== "tools/call" || !object(call.params)) return null;
  const { name, arguments: args } = call.params;
  return typeof name === "string" && object(args) ? { id: call.id, tool: name, args } : null;
}

const SOURCE_REFRESH_OPERATION = "records.refresh_source";

/**
 * Whether the call asks the cell to refresh a connected source. The operation alone decides: its
 * own arguments, an object or JSON text, choose nothing here, and the cell explains a bad one.
 *
 * Only a body that holds the operation's name is parsed, so other calls cost one search of their
 * bytes. JSON may write the name with escapes. Such a call gets no header, and the cell then
 * answers that it could not check the connection, which is safe.
 */
export function asksForSourceRefresh(body: Uint8Array): boolean {
  const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (!bytes.includes(SOURCE_REFRESH_OPERATION)) return false;
  const call = cloudToolCall(body);
  return call?.tool === "manage_memory" && call.args.operation === SOURCE_REFRESH_OPERATION;
}

/** The arguments of a list delivery; null for any other call. The cell also reads them as JSON text. */
function listDeliveryArguments({ tool, args }: CloudToolCall): Record<string, unknown> | null {
  if (tool !== "manage_memory" || args.operation !== `records.${CLOUD_LIST_OPERATION}`) return null;
  let given = args.arguments;
  if (typeof given === "string") {
    try {
      given = JSON.parse(given);
    } catch {
      return null;
    }
  }
  return object(given) ? given : null;
}

/** Whether the call sends a list to Soundiiz, the one provider that a list can go to. */
export function deliversToSoundiiz(call: CloudToolCall): boolean {
  const connection = listDeliveryArguments(call)?.connection;
  return object(connection) && connection.provider === SOUNDIIZ;
}

const LIST_KEYS: ReadonlySet<string> = new Set(["connection", "title", "rows"]);
const LIST_CONNECTION_KEYS: ReadonlySet<string> = new Set([
  "provider",
  "destination",
  "description",
]);
const LIST_TRACK_KEYS: ReadonlySet<string> = new Set(["title", "artists", "album", "isrc"]);

/**
 * The digest of the texts that a delivery sends, exactly as the client wrote them: the broker
 * computes it again and refuses any other list. A key that the digest does not cover, or a value
 * of another shape, gives no digest, and the cell explains to the caller what is wrong with it.
 */
function listDigest(args: Record<string, unknown>): string | null {
  const only = (value: Record<string, unknown>, keys: ReadonlySet<string>) =>
    Object.keys(value).every((key) => keys.has(key));
  const text = (value: unknown): value is string =>
    typeof value === "string" && !/[\uD800-\uDFFF]/u.test(value);
  const optional = (value: unknown) => value === undefined || value === null || text(value);
  // An artist is one text or a list of them, and the cell reads the album and the ISRC the same way.
  const names = (value: unknown) =>
    optional(value) || (Array.isArray(value) && value.every((name) => text(name)));
  const { connection, title, rows } = args;
  // The cell reads an argument that is null as absent, but only at this level.
  const given = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== null));
  if (!only(given, LIST_KEYS) || !object(connection) || !only(connection, LIST_CONNECTION_KEYS))
    return null;
  const { provider, destination, description } = connection;
  if (!text(provider) || !text(title) || !optional(destination) || !optional(description))
    return null;
  if (!Array.isArray(rows) || rows.length < 1) return null;
  const tracks: unknown[] = [];
  for (const row of rows) {
    if (!object(row) || !only(row, LIST_TRACK_KEYS) || !text(row.title)) return null;
    if (!names(row.artists) || !names(row.album) || !names(row.isrc)) return null;
    tracks.push([row.title, row.artists ?? null, row.album ?? null, row.isrc ?? null]);
  }
  const list = [provider, title, destination ?? null, description ?? null, tracks];
  return createHash("sha256").update(JSON.stringify(list), "utf8").digest("hex");
}

/**
 * OAuth cell identity, not MCP headers or caller-selected routing, owns this grant. A list is signed
 * only for Soundiiz and only when `soundiizOn` says that the person's switch, read for this same
 * parsed call, is on.
 */
export function cloudArtifactGrant(
  call: CloudToolCall,
  cell: string,
  key: KeyObject,
  soundiizOn: boolean
): string | null {
  const { tool: operation, args } = call;
  const delivery = listDeliveryArguments(call);
  if (delivery) {
    if (!soundiizOn || !deliversToSoundiiz(call)) return null;
    const digest = listDigest(delivery);
    if (digest === null) return null;
    const issued = Date.now();
    return signGrant(
      {
        v: 1,
        aud: GRANT_AUDIENCE,
        sub: cell,
        op: CLOUD_LIST_OPERATION,
        jti: randomUUID(),
        issued_ms: issued,
        exp: Math.floor(issued / 1000) + CLOUD_LIST_WINDOW_SECONDS,
        list_sha256: digest,
      },
      key
    );
  }
  if (!OPERATIONS.has(operation)) return null;
  if (operation === "save_source" && asksToFetchLink(args)) {
    // The grant binds the exact string, never a trimmed or rewritten one, so a value that is
    // not a plain string within the bound signs nothing.
    if (!validString(args.url, URL_MAX_CHARS) || !args.url) return null;
    const issued = Date.now();
    return signGrant(
      {
        v: 1,
        aud: GRANT_AUDIENCE,
        sub: cell,
        op: CLOUD_ACQUIRE_OPERATION,
        jti: randomUUID(),
        issued_ms: issued,
        exp: Math.floor(issued / 1000) + CLOUD_ACQUIRE_WINDOW_SECONDS,
        url_sha256: createHash("sha256").update(args.url, "utf8").digest("hex"),
        max_bytes: CLOUD_ACQUIRE_MAX_BYTES,
      },
      key
    );
  }
  if (
    !Array.isArray(args.files) ||
    args.files.length < 1 ||
    args.files.length > CLOUD_ARTIFACT_MAX_FILES
  )
    return null;
  const handles = args.files.map(descriptorDigest);
  if (handles.some((handle) => handle === null)) return null;
  const issued = Date.now();
  return signGrant(
    {
      v: 1,
      aud: GRANT_AUDIENCE,
      sub: cell,
      op: operation,
      jti: randomUUID(),
      issued_ms: issued,
      exp: Math.floor(issued / 1000) + 60,
      handles,
      max_files: CLOUD_ARTIFACT_MAX_FILES,
      max_bytes: CLOUD_ARTIFACT_MAX_BYTES,
    },
    key
  );
}
