/**
 * The re-key reply (make-cloud-cells-operator-resistant D3, task 5.19). A cell that carries the
 * re-key marker is `read_only`, and the cell itself decides which calls write: it refuses each one
 * with its structured `CLOUD_CELL_READ_ONLY` error. The gateway reads that typed code from the
 * cell's answer and replaces the refusal with one that says a re-key is running and when to retry.
 * Every other answer, a read's included, is relayed byte for byte. A rewritten JSON message or
 * batch is re-serialised; a rewritten event keeps its other SSE lines and re-serialises only data.
 */
import { MAX_PREPARED_BODY_BYTES } from "./cloud-artifacts";

/** The code of the refusal the cell gives a write while it serves read-only. */
const CELL_READ_ONLY_CODE = "CLOUD_CELL_READ_ONLY";
export const CELL_REKEYING_CODE = "CELL_REKEYING";
const CR = 0x0d;
const LF = 0x0a;
const COLON = 0x3a;
const SPACE = 0x20;
const textDecoder = new TextDecoder("utf-8", { fatal: true });
const textEncoder = new TextEncoder();

type JsonRpcMessage = { id?: unknown; result?: Record<string, unknown> };

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isReadOnlyRefusal(message: unknown): message is JsonRpcMessage {
  const structured = record(record(record(message)?.result)?.structuredContent);
  return record(structured?.error)?.code === CELL_READ_ONLY_CODE;
}

export function rekeyingError(retryAt: string) {
  return {
    code: CELL_REKEYING_CODE,
    message: `a re-key is running, retry at ${retryAt}`,
    remediation: `retry at ${retryAt}`,
    retry_at: retryAt,
  } as const;
}

function rekeyingText(retryAt: string): string {
  return `Evermatter cannot save right now because a re-key is running. Retry at ${retryAt}.`;
}

function rekeyingContent(content: unknown, refusalText: string | null, text: string): unknown[] {
  const items = Array.isArray(content) ? content : [];
  let replaced = false;
  const rewritten = items.map((item) => {
    const part = record(item);
    if (replaced || refusalText === null || part?.type !== "text" || part.text !== refusalText) {
      return item;
    }
    replaced = true;
    return { ...part, text };
  });
  return replaced ? rewritten : [{ type: "text", text }, ...items];
}

function rekeyingMessage(message: JsonRpcMessage, retryAt: string): JsonRpcMessage {
  const text = rekeyingText(retryAt);
  const structured = record(message.result?.structuredContent) ?? {};
  const refusal = record(structured.error);
  const refusalText = typeof refusal?.message === "string" ? refusal.message : null;
  return {
    ...message,
    result: {
      ...message.result,
      content: rekeyingContent(message.result?.content, refusalText, text),
      structuredContent: {
        ...structured,
        error: rekeyingError(retryAt),
      },
    },
  };
}

/** One JSON-RPC value (a message or a batch) with each read-only refusal replaced, or null. */
function replaceInValue(value: unknown, retryAt: string): unknown | null {
  if (Array.isArray(value)) {
    if (!value.some(isReadOnlyRefusal)) return null;
    return value.map((item) => (isReadOnlyRefusal(item) ? rekeyingMessage(item, retryAt) : item));
  }
  return isReadOnlyRefusal(value) ? rekeyingMessage(value, retryAt) : null;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Whether the cell's answer is an event stream rather than one JSON value. */
export function isEventStreamContentType(contentType: string | null): boolean {
  return contentType?.toLowerCase().startsWith("text/event-stream") ?? false;
}

/**
 * One JSON answer with its read-only refusals replaced by the re-key reply, or null when it holds
 * none. The rewritten value is re-serialised, so its bytes are not the cell's own.
 */
export function rekeyReplyBody(bytes: Uint8Array, retryAt: string): Uint8Array<ArrayBuffer> | null {
  let text: string;
  try {
    text = textDecoder.decode(bytes);
  } catch {
    return null;
  }
  const value = replaceInValue(parse(text), retryAt);
  return value === null ? null : textEncoder.encode(JSON.stringify(value));
}

type FrameScanner = {
  lineHasBytes: boolean;
  crPending: boolean;
  endAfterCr: boolean;
};

/**
 * Scans SSE bytes for the blank line that ends a frame. CR is held until the next byte so CRLF is
 * one line ending, including when the two bytes reach the gateway in different network chunks.
 * Each returned index is the end of one complete frame inside `chunk`; index zero means a CR at
 * the previous chunk's end already ended the frame before this chunk's first byte.
 */
function scanChunk(chunk: Uint8Array, scanner: FrameScanner): number[] {
  const ends: number[] = [];
  let index = 0;
  while (index < chunk.length) {
    const byte = chunk[index];
    if (scanner.crPending) {
      if (byte === LF) {
        const frameEnded = scanner.endAfterCr;
        scanner.crPending = false;
        scanner.endAfterCr = false;
        scanner.lineHasBytes = false;
        index += 1;
        if (frameEnded) ends.push(index);
        continue;
      }
      const frameEnded = scanner.endAfterCr;
      scanner.crPending = false;
      scanner.endAfterCr = false;
      scanner.lineHasBytes = false;
      if (frameEnded) {
        ends.push(index);
        continue;
      }
    }
    if (byte === CR) {
      scanner.crPending = true;
      scanner.endAfterCr = !scanner.lineHasBytes;
      scanner.lineHasBytes = false;
      index += 1;
      continue;
    }
    if (byte === LF) {
      const frameEnded = !scanner.lineHasBytes;
      scanner.lineHasBytes = false;
      index += 1;
      if (frameEnded) ends.push(index);
      continue;
    }
    scanner.lineHasBytes = true;
    index += 1;
  }
  return ends;
}

type FrameLine = { content: Uint8Array; ending: Uint8Array };
const EMPTY_BYTES = new Uint8Array();

function splitFrameLines(frame: Uint8Array): FrameLine[] {
  const lines: FrameLine[] = [];
  let start = 0;
  let index = 0;
  while (index < frame.length) {
    const byte = frame[index];
    if (byte !== CR && byte !== LF) {
      index += 1;
      continue;
    }
    let end = index + 1;
    if (byte === CR && frame[end] === LF) end += 1;
    lines.push({ content: frame.subarray(start, index), ending: frame.subarray(index, end) });
    start = end;
    index = end;
  }
  if (start < frame.length) {
    lines.push({ content: frame.subarray(start), ending: EMPTY_BYTES });
  }
  return lines;
}

function asciiEquals(bytes: Uint8Array, text: string): boolean {
  if (bytes.length !== text.length) return false;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

/** A line's SSE `data` value, including the empty value of a bare `data` line, or null. */
function dataValue(line: Uint8Array): Uint8Array | null {
  const colon = line.indexOf(COLON);
  if (colon === -1) return asciiEquals(line, "data") ? EMPTY_BYTES : null;
  if (!asciiEquals(line.subarray(0, colon), "data")) return null;
  const value = line.subarray(colon + 1);
  return value[0] === SPACE ? value.subarray(1) : value;
}

function joinedData(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, parts.length - 1));
  let offset = 0;
  for (const [index, part] of parts.entries()) {
    bytes.set(part, offset);
    offset += part.length;
    if (index + 1 < parts.length) bytes[offset++] = LF;
  }
  return bytes;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

/**
 * Rewrites one complete event frame when its joined data fields parse as a JSON-RPC value carrying
 * the cell's typed refusal. An untouched frame is returned as the exact input bytes, comments and
 * line endings included. A rewritten frame keeps every non-data line in place, replaces the data
 * fields with one one-line JSON value at the first field, and keeps the final blank line.
 */
function rewriteEventFrame(frame: Uint8Array, retryAt: string): Uint8Array {
  const lines = splitFrameLines(frame);
  const dataLines: Array<{ index: number; value: Uint8Array }> = [];
  for (const [index, line] of lines.entries()) {
    const value = dataValue(line.content);
    if (value !== null) dataLines.push({ index, value });
  }
  if (dataLines.length === 0) return frame;

  let data: string;
  try {
    data = textDecoder.decode(joinedData(dataLines.map((line) => line.value)));
  } catch {
    return frame;
  }
  const value = replaceInValue(parse(data), retryAt);
  if (value === null) return frame;

  const rewritten = textEncoder.encode(`data: ${JSON.stringify(value)}`);
  const dataIndexes = new Set(dataLines.map((line) => line.index));
  const firstDataIndex = dataLines[0].index;
  const pieces: Uint8Array[] = [];
  for (const [index, line] of lines.entries()) {
    if (dataIndexes.has(index)) {
      if (index === firstDataIndex) pieces.push(rewritten, line.ending);
      continue;
    }
    pieces.push(line.content, line.ending);
  }
  return Buffer.concat(pieces);
}

/**
 * Relays an event stream as events arrive, rewriting only a complete frame whose joined data is a
 * typed read-only refusal. A frame over the prepared-body cap is passed through untouched: once the
 * cap is crossed its buffered prefix is released and the rest of that frame is never retained.
 * Pulling downstream pulls upstream, and downstream cancellation cancels the upstream reader.
 */
export function rekeyingEventStream(
  body: ReadableStream<Uint8Array>,
  retryAt: string
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const scanner: FrameScanner = { lineHasBytes: false, crPending: false, endAfterCr: false };
  const outgoing: Uint8Array[] = [];
  let frameChunks: Uint8Array[] = [];
  let frameBytes = 0;
  let oversized = false;

  const enqueue = (chunk: Uint8Array) => {
    if (chunk.byteLength > 0) outgoing.push(chunk);
  };
  const append = (chunk: Uint8Array) => {
    if (chunk.byteLength === 0) return;
    if (oversized) {
      enqueue(chunk);
      return;
    }
    if (frameBytes + chunk.byteLength > MAX_PREPARED_BODY_BYTES) {
      oversized = true;
      for (const buffered of frameChunks) enqueue(buffered);
      frameChunks = [];
      frameBytes = 0;
      enqueue(chunk);
      return;
    }
    frameChunks.push(chunk);
    frameBytes += chunk.byteLength;
  };
  const completeFrame = () => {
    if (!oversized) {
      const frame = concat(frameChunks);
      if (frame.byteLength > 0) enqueue(rewriteEventFrame(frame, retryAt));
    }
    frameChunks = [];
    frameBytes = 0;
    oversized = false;
  };
  const flushIncomplete = () => {
    for (const chunk of frameChunks) enqueue(chunk);
    frameChunks = [];
    frameBytes = 0;
    oversized = false;
  };
  const processChunk = (chunk: Uint8Array) => {
    const ends = scanChunk(chunk, scanner);
    let start = 0;
    for (const end of ends) {
      append(chunk.subarray(start, end));
      completeFrame();
      start = end;
    }
    if (start < chunk.length) append(chunk.subarray(start));
  };
  const finish = () => {
    if (scanner.crPending && scanner.endAfterCr) completeFrame();
    else flushIncomplete();
  };

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          while (outgoing.length === 0) {
            const next = await reader.read();
            if (next.done) {
              finish();
              if (outgoing.length === 0) {
                controller.close();
                return;
              }
              break;
            }
            processChunk(next.value);
          }
          const chunk = outgoing.shift();
          if (chunk) controller.enqueue(chunk);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel(reason) {
        return reader.cancel(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 1 }
  );
}

/**
 * Reads one non-stream cell answer up to the prepared-body cap. A larger answer is no refusal: it
 * comes back as a stream that replays what was read and then the rest.
 */
export async function readBoundedCellAnswer(
  body: ReadableStream<Uint8Array>
): Promise<{ bytes: Uint8Array<ArrayBuffer> } | { stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return { bytes: Buffer.concat(chunks) };
    chunks.push(value);
    size += value.byteLength;
    if (size > MAX_PREPARED_BODY_BYTES) {
      return {
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks.splice(0)) controller.enqueue(chunk);
          },
          async pull(controller) {
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel(reason) {
            return reader.cancel(reason).catch(() => undefined);
          },
        }),
      };
    }
  }
}
