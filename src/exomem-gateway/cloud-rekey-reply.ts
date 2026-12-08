/**
 * The re-key reply (make-cloud-cells-operator-resistant D3, task 5.19). A cell that carries the
 * re-key marker is `read_only`, and the cell itself decides which calls write: it refuses each one
 * with its structured `CLOUD_CELL_READ_ONLY` error. The gateway reads that typed code from the
 * cell's answer and replaces the refusal with one that says a re-key is running and when to retry.
 * Every other answer, a read's included, is relayed byte for byte.
 */
import { MAX_PREPARED_BODY_BYTES } from "./cloud-artifacts";

/** The code of the refusal the cell gives a write while it serves read-only. */
const CELL_READ_ONLY_CODE = "CLOUD_CELL_READ_ONLY";
export const CELL_REKEYING_CODE = "CELL_REKEYING";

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

function rekeyingMessage(message: JsonRpcMessage, retryAt: string): JsonRpcMessage {
  const text = `Evermatter cannot save right now because a re-key is running. Retry at ${retryAt}.`;
  return {
    ...message,
    result: {
      ...message.result,
      content: [{ type: "text", text }],
      structuredContent: {
        error: {
          code: CELL_REKEYING_CODE,
          message: `a re-key is running, retry at ${retryAt}`,
          remediation: `retry at ${retryAt}`,
          retry_at: retryAt,
        },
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

/**
 * The cell's answer with its read-only refusals replaced by the re-key reply, or null when it
 * holds none. A JSON body is one value; an event stream carries one message per `data:` line,
 * as the MCP server writes it. A message split over several `data:` lines is left as it is.
 */
export function rekeyReplyBody(
  bytes: Uint8Array,
  contentType: string | null,
  retryAt: string
): Uint8Array<ArrayBuffer> | null {
  const text = new TextDecoder().decode(bytes);
  if (contentType?.toLowerCase().startsWith("text/event-stream")) {
    let replaced = false;
    const lines = text.split(/(\r\n|\r|\n)/).map((line) => {
      if (!line.startsWith("data:")) return line;
      const value = replaceInValue(parse(line.slice(5).trimStart()), retryAt);
      if (value === null) return line;
      replaced = true;
      return `data: ${JSON.stringify(value)}`;
    });
    return replaced ? new TextEncoder().encode(lines.join("")) : null;
  }
  const value = replaceInValue(parse(text), retryAt);
  return value === null ? null : new TextEncoder().encode(JSON.stringify(value));
}

/**
 * Reads a cell's answer up to the prepared-body cap. A larger answer is no refusal: it comes back
 * as a stream that replays what was read and then the rest.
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
            return reader.cancel(reason);
          },
        }),
      };
    }
  }
}
