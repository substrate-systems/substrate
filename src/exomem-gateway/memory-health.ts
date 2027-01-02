import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { runFunctionalHealthCheck } from "../lib/exomem-hosted/functional-health";

const EDIT = "edit_note";
const READ = "read_page";
const SEARCH = "search_memory";

/**
 * How old the page's text may get before a run writes a new one. A memory never forgets, so each write adds to the cell
 * for good, while a read and a search add almost nothing. The check runs every 15 minutes; 5 minutes less than an hour
 * lets each fourth run write although runs start a few seconds early or late.
 */
const WRITE_EVERY_MS = 55 * 60_000;
const NONCE = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

/** The server puts the reply of some tools, search among them, one level deeper, under `result` alone. */
const Wrapped = z.strictObject({ result: z.looseObject({}) });
/** A refusal arrives as an ordinary result that holds `error`, not as an MCP error. */
const Refused = z.object({ error: z.object({ code: z.string() }) });
/** `id` names the version that was read. An edit takes it back, and is refused once the page has changed. */
const Page = z.object({
  id: z.string().min(1),
  body: z.string(),
  frontmatter: z.object({ updated: z.string() }),
});
const Found = z.object({ hits: z.array(z.object({ id: z.string() })) });

export type MemoryHealthConfig = {
  url: string;
  bearer: string;
  page: string;
  bodyTemplate: string;
  timeoutMs: number;
};

function loadMemoryHealthConfig(): MemoryHealthConfig {
  const config = z
    .object({
      url: z.url(),
      bearer: z.string().min(1),
      page: z.string().min(1),
      bodyTemplate: z.string().min(1).max(32_000),
      timeoutMs: z.coerce.number().int().min(100).max(20_000),
    })
    .parse({
      url: process.env.EXOMEM_HEALTH_MEMORY_MCP_URL,
      bearer: process.env.EXOMEM_HEALTH_MEMORY_BEARER,
      page: process.env.EXOMEM_HEALTH_MEMORY_PAGE,
      bodyTemplate: process.env.EXOMEM_HEALTH_MEMORY_BODY_TEMPLATE,
      timeoutMs: process.env.EXOMEM_HEALTH_MEMORY_TIMEOUT_MS ?? 15_000,
    });
  // The nonce placeholder is a fixed synthetic protocol token; the page vocabulary stays configuration.
  if (!config.bodyTemplate.includes("{{nonce}}"))
    throw new Error("HEALTH_NONCE_PLACEHOLDER_REQUIRED");
  return config;
}

function bodyWith(template: string, nonce: string): string {
  return template.split("{{nonce}}").join(nonce).trim();
}

/**
 * Whether the cell still gives back and finds the text that an earlier run wrote, and takes a new one when it is due.
 * The search comes before the write: a cell indexes a new text shortly after it took it, so the next run searches it.
 * A page that does not hold this check's text, as on the first run, is only written and read.
 */
export async function proveMemoryRoundTrip(config: MemoryHealthConfig): Promise<boolean> {
  const deadline = AbortSignal.timeout(config.timeoutMs);
  const transport = new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: { headers: { authorization: `Bearer ${config.bearer}` } },
    fetch: async (url, init) => {
      const response = await fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([deadline, ...(init?.signal ? [init.signal] : [])]),
      });
      if (!response.body) return response;
      let bytes = 0;
      const boundedBody = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            bytes += chunk.byteLength;
            if (bytes > 256 * 1024) throw new Error("HEALTH_MEMORY_RESPONSE_TOO_LARGE");
            controller.enqueue(chunk);
          },
        })
      );
      return new Response(boundedBody, { status: response.status, headers: response.headers });
    },
    reconnectionOptions: {
      maxRetries: 0,
      maxReconnectionDelay: 0,
      initialReconnectionDelay: 0,
      reconnectionDelayGrowFactor: 1,
    },
  });
  const client = new Client({ name: "exomem-functional-health", version: "1" });
  const requestOptions = { signal: deadline, timeout: config.timeoutMs };
  async function call(name: string, arguments_: Record<string, unknown>): Promise<unknown> {
    const result = await client.callTool(
      { name, arguments: arguments_ },
      undefined,
      requestOptions
    );
    const wrapped = Wrapped.safeParse(result.structuredContent);
    const reply = wrapped.success ? wrapped.data.result : result.structuredContent;
    const refused = Refused.safeParse(reply);
    if (refused.success)
      throw new Error(`HEALTH_MEMORY_REFUSED ${name} ${refused.data.error.code}`);
    if (result.isError) throw new Error(`HEALTH_MEMORY_TOOL_FAILED ${name}`);
    return reply;
  }
  const readPage = async () => Page.parse(await call(READ, { page: config.page }));
  try {
    await client.connect(transport, requestOptions);
    const page = await readPage();
    const text = page.body.trim();
    const held = text.match(NONCE)?.find((nonce) => bodyWith(config.bodyTemplate, nonce) === text);
    let found = true;
    if (held) {
      const { hits } = Found.parse(await call(SEARCH, { query: held }));
      // The id names one version of the page, so an index that kept an earlier one does not pass.
      found = hits.some((hit) => hit.id === page.id);
    }
    const age = Date.now() - Date.parse(page.frontmatter.updated);
    // A time that cannot be read counts as due; the write replaces it.
    if (held && age >= 0 && age < WRITE_EVERY_MS) return found;
    const body = bodyWith(config.bodyTemplate, randomUUID());
    await call(EDIT, {
      note: page.id,
      why: "Refresh the isolated functional health nonce.",
      action: "replace_body",
      body,
    });
    return (await readPage()).body.trim() === body && found;
  } finally {
    await client.close();
  }
}

export function runMemoryHealthCheck(): Promise<boolean> {
  return runFunctionalHealthCheck("memory", () => proveMemoryRoundTrip(loadMemoryHealthConfig()));
}
