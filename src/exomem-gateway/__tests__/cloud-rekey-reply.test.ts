import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_PREPARED_BODY_BYTES } from "../cloud-artifacts";
import { rekeyingEventStream, rekeyReplyBody } from "../cloud-rekey-reply";

const RETRY_AT = "2027-01-02T03:04:05.000Z";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

function refusal(id: number, padding = "") {
  const text = `this Evermatter Cloud cell is serving read-only${padding}`;
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [
        { type: "text", text },
        { type: "text", text: "the write was not applied" },
      ],
      structuredContent: {
        service_notice: {
          kind: "maintenance",
          say: "Tell the user once in this conversation: maintenance starts soon.",
        },
        diagnostics: { lease: "read_only", request: "fixture" },
        error: {
          code: "CLOUD_CELL_READ_ONLY",
          message: "this Evermatter Cloud cell is serving read-only",
          remediation: "wait for the cell to leave read-only mode, or read instead of write",
        },
      },
      isError: false,
    },
  };
}

function rekeying(id: number, padding = "") {
  const original = refusal(id, padding);
  const text = `Evermatter cannot save right now because a re-key is running. Retry at ${RETRY_AT}.`;
  return {
    ...original,
    result: {
      ...original.result,
      content: original.result.content.map((item, index) =>
        index === 0 ? { ...item, text } : item
      ),
      structuredContent: {
        ...original.result.structuredContent,
        error: {
          code: "CELL_REKEYING",
          message: `a re-key is running, retry at ${RETRY_AT}`,
          remediation: `retry at ${RETRY_AT}`,
          retry_at: RETRY_AT,
        },
      },
    },
  };
}

function controlledStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled: unknown;
  const stream = new ReadableStream<Uint8Array>({
    start(control) {
      controller = control;
    },
    cancel(reason) {
      cancelled = reason;
    },
  });
  return {
    stream,
    controller,
    cancelled: () => cancelled,
  };
}

function chunkText(chunk: Uint8Array | undefined): string {
  assert.ok(chunk);
  return decoder.decode(chunk);
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return decoder.decode(Buffer.concat(chunks));
}

describe("re-keying JSON replies", () => {
  it("keeps the cell's service notice, diagnostics and other content items", () => {
    const reply = rekeyReplyBody(bytes(JSON.stringify(refusal(8))), RETRY_AT);
    assert.ok(reply);
    const rewritten = JSON.parse(decoder.decode(reply));
    assert.deepEqual(rewritten, rekeying(8));
    assert.deepEqual(rewritten.result.structuredContent.service_notice, {
      kind: "maintenance",
      say: "Tell the user once in this conversation: maintenance starts soon.",
    });
    assert.deepEqual(rewritten.result.structuredContent.diagnostics, {
      lease: "read_only",
      request: "fixture",
    });
    assert.deepEqual(rewritten.result.content[1], {
      type: "text",
      text: "the write was not applied",
    });
  });

  it("leaves an answer without the typed refusal unchanged", () => {
    assert.equal(
      rekeyReplyBody(bytes(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })), RETRY_AT),
      null
    );
  });
});

describe("re-keying event stream replies", () => {
  it("delivers an early progress event before upstream ends and rewrites the later refusal", async () => {
    const source = controlledStream();
    const relay = rekeyingEventStream(source.stream, RETRY_AT).getReader();
    const progress =
      'event: progress\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n';

    const firstRead = relay.read();
    source.controller.enqueue(bytes(progress));
    const first = await firstRead;
    assert.equal(first.done, false);
    assert.equal(chunkText(first.value), progress);

    const terminal = `event: message\r\ndata: ${JSON.stringify(refusal(3))}\r\n\r\n`;
    const secondRead = relay.read();
    source.controller.enqueue(bytes(terminal));
    const second = await secondRead;
    assert.equal(second.done, false);
    assert.equal(
      chunkText(second.value),
      `event: message\r\ndata: ${JSON.stringify(rekeying(3))}\r\n\r\n`
    );

    const endRead = relay.read();
    source.controller.close();
    assert.equal((await endRead).done, true);
  });

  it("holds an event split across network chunks, including a split CRLF blank line", async () => {
    const source = controlledStream();
    const relay = rekeyingEventStream(source.stream, RETRY_AT).getReader();
    const frame = "data: hello\r\n\r\n";
    const splitAt = frame.length - 1;
    const read = relay.read();
    source.controller.enqueue(bytes(frame.slice(0, splitAt)));

    let settled = false;
    void read.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(settled, false);

    source.controller.enqueue(bytes(frame.slice(splitAt)));
    const complete = await read;
    assert.equal(complete.done, false);
    assert.equal(chunkText(complete.value), frame);

    const endRead = relay.read();
    source.controller.close();
    assert.equal((await endRead).done, true);
  });

  it("joins multi-line data before parsing and emits one rewritten data line", async () => {
    const pretty = JSON.stringify(refusal(4), null, 2);
    const frame = `${pretty
      .split("\n")
      .map((line) => `data: ${line}`)
      .join("\r\n")}\r\n\r\n`;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes(frame));
        controller.close();
      },
    });

    assert.equal(
      await readAll(rekeyingEventStream(source, RETRY_AT)),
      `data: ${JSON.stringify(rekeying(4))}\r\n\r\n`
    );
  });

  it("parses CR-only line endings", async () => {
    const frame = `event: message\rdata: ${JSON.stringify(refusal(5))}\r\r`;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes(frame));
        controller.close();
      },
    });

    assert.equal(
      await readAll(rekeyingEventStream(source, RETRY_AT)),
      `event: message\rdata: ${JSON.stringify(rekeying(5))}\r\r`
    );
  });

  it("relays a frame over the cap untouched", async () => {
    const padded = refusal(6, "x".repeat(MAX_PREPARED_BODY_BYTES));
    const frame = `data: ${JSON.stringify(padded)}\n\n`;
    assert.ok(frame.length > MAX_PREPARED_BODY_BYTES);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes(frame));
        controller.close();
      },
    });

    assert.equal(await readAll(rekeyingEventStream(source, RETRY_AT)), frame);
  });

  it("relays an incomplete tail untouched at EOF", async () => {
    const tail = 'data: {"jsonrpc":"2.0"';
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes(tail));
        controller.close();
      },
    });

    assert.equal(await readAll(rekeyingEventStream(source, RETRY_AT)), tail);
  });

  it("cancels the upstream reader when the client cancels", async () => {
    const source = controlledStream();
    const relay = rekeyingEventStream(source.stream, RETRY_AT).getReader();
    const pending = relay.read();
    await relay.cancel("client gone");
    assert.equal(source.cancelled(), "client gone");
    assert.equal((await pending).done, true);
  });
});
