// A stand-in for the Cloud gateway and the cell behind it, for Home's end-to-end
// tests. The web server calls it exactly as it calls the real gateway: one MCP
// `tools/call` POST with a short-lived bearer. Like the gateway, it resolves the
// bearer with the real token lookup against the database, so each call reaches only
// the token's own tenant. Behind that, each tenant gets a small in-memory cell with
// the levels and activity the tests set through /__control.

import { describeCollection, type FakeCollection, queryCollections } from "./fake-collections";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer } from "node:https";
import { findCloudOAuthAccessToken } from "../../src/lib/exomem-hosted/cloud-oauth";
import { digestSecret } from "../../src/lib/exomem-hosted/security";
import { fakePaddle } from "./fake-paddle";

type Level = "off" | "light" | "balanced" | "maximal";

export type FakeCellState = {
  levels: { coding: Level; conversation: Level };
  /** An operator fixed the levels: every write is refused. */
  operator: boolean;
  noteCount: number | null;
  events: {
    app_id?: string | null;
    client: string | null;
    action: "recalled" | "saved";
    items: number | null;
    at: string;
  }[];
  since: string;
  /** What `read_instructions` answers for the `whats_new` section. */
  whatsNew: {
    version: string;
    releases: {
      version: string;
      released_on: string;
      notes: string[];
      items?: { title: string | null; text: string; group?: string | null }[];
    }[];
  };
  pasteCalls?: string[];
  dropPasteReceipt?: boolean;
  pasteWarnings?: string[];
  pasteWarningCount?: number;
  // Replaces the save_source answer, so a test can send Home a malformed or refused receipt.
  // null clears an override: JSON drops undefined, and /__control merges.
  pasteAnswer?: unknown;
  pasteRefusal?: string | null;
  /** What Library reads: the memory's own counts, its map, and its pages, the newest first. */
  library?: {
    "note-types": unknown;
    "entity-types": unknown;
    map: unknown;
    /** What the memory joins to a topic, by the topic's key. */
    byTopic?: Record<string, unknown>;
    pages: LibraryPage[];
  };
  /** What Collections and Plans read: each with its fields and its rows. */
  collections?: FakeCollection[];
  /** Calls of Library whose text this names are held back until it is cleared. */
  libraryHeld?: string | null;
  viewerMap?: unknown;
  viewerSearch?: unknown;
  viewerNotes?: Record<string, unknown>;
  /**
   * The filing view's record per import ID. Unset, the stand-in is a cell without the
   * import filer, which refuses the view.
   */
  filing?: Record<string, unknown>;
};

type LibraryPage = {
  id: string;
  type: string;
  title: string;
  updated: string;
  excerpt?: string;
  path?: string;
  media_type?: string;
  entity_type?: string;
  tags?: string[];
  projects?: string[];
};

/** The memory server's search, as far as Library asks it: its filters, and pages of a list. */
function searchLibrary(pages: LibraryPage[], args: Record<string, unknown>) {
  const filters = JSON.stringify(args.filters ?? {});
  const until = /"\$lte":"([^"]+)"/.exec(filters)?.[1];
  const has = (list: unknown, value?: string) =>
    !Array.isArray(list) || (value !== undefined && list.includes(value));
  const found = pages.filter(
    (page) =>
      has(args.types, page.type) &&
      has(args.file_types, page.media_type) &&
      (!args.tags || page.tags?.includes("evidence")) &&
      (!filters.includes('"$contains":"evidence"') || !page.tags?.includes("evidence")) &&
      (!filters.includes('"page.type":{"$eq":"source"}') || page.type !== "source") &&
      (!until || page.updated <= until) &&
      (!args.projects || page.projects?.some((key) => has(args.projects, key))) &&
      `${page.title} ${page.excerpt ?? ""}`.toLowerCase().includes(String(args.query).toLowerCase())
  );
  // One question ranks 100 pages, however many there are.
  const ranked = found.slice(0, 100);
  const from = Number(args.more ?? 0);
  const to = from + Number(args.limit);
  return {
    hits: ranked.slice(from, to).map(({ id, type, title, updated, excerpt, path, media_type }) => ({
      id,
      type,
      title,
      updated,
      excerpt,
      ...(args.detail === "full" && { path, media_type }),
    })),
    ...(to < ranked.length && { continuation: String(to) }),
    ...(to < found.length && { more_may_match: true }),
  };
}

function initialState(): FakeCellState {
  return {
    // The cell's defaults: chat apps maximal, coding agents balanced.
    levels: {
      coding: "balanced",
      conversation: "maximal",
    },
    operator: false,
    noteCount: 0,
    events: [],
    since: new Date(Date.now() - 3_600_000).toISOString(),
    whatsNew: { version: "1.0.0", releases: [] },
  };
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

export function startFakeCell(options: {
  port: number;
  /** Plain HTTP, loopback only: the tests read and set each tenant's cell here. */
  controlPort: number;
  key: string;
  cert: string;
  resource: string;
}): Promise<{ close: () => Promise<void> }> {
  const cells = new Map<string, FakeCellState>();
  const cell = (tenantId: string) => {
    let state = cells.get(tenantId);
    if (!state) {
      state = initialState();
      cells.set(tenantId, state);
    }
    return state;
  };

  // Like the real cell, the fake answers only the tool names it serves and refuses any
  // other name, so a call by a name the cell does not list fails here too. The
  // viewer's three reads still use command names; they move to public tools separately.
  function call(
    state: FakeCellState,
    name: string,
    args: Record<string, unknown>
  ): { refused: string } | { answer: unknown } {
    if (name === "save_source") {
      if (
        typeof args.content !== "string" ||
        args.title !== "Pasted text" ||
        args.source_kind !== "pasted-text" ||
        args.detail !== "full"
      ) {
        return { refused: "Invalid Source call" };
      }
      const calls = (state.pasteCalls ??= []);
      const reused = calls.includes(args.content);
      calls.push(args.content);
      if (state.pasteRefusal != null) return { refused: state.pasteRefusal };
      if (state.pasteAnswer != null) return { answer: state.pasteAnswer };
      return {
        answer: {
          id: "fixture-source",
          warnings: state.pasteWarnings ?? [],
          ...(reused ? { capture_outcome: "reused" } : {}),
          diagnostics: {
            operational: {
              ok: true,
              terminal: true,
              mutated: !reused,
              state: reused ? "settled" : "committed",
              receipt_id: "fixture-receipt",
              path: "Knowledge Base/Sources/Pasted Text/fixture.md",
              warnings_count: state.pasteWarningCount ?? state.pasteWarnings?.length ?? 0,
            },
          },
        },
      };
    }
    // A memory server puts the map and a search under `result`, and a page at the top.
    if (name === "inspect_memory" && args.operation === "graph.map")
      return { answer: { result: state.viewerMap ?? { available: false } } };
    // A served memory refuses a field that it keeps no index for.
    if (name === "search_memory" && JSON.stringify(args).includes("page.frontmatter:"))
      return { answer: { result: { error: { code: "UNSUPPORTED_FILTER_FIELD" } } } };
    if (state.library && name === "search_memory" && Number(args.limit) >= 25)
      return { answer: { result: searchLibrary(state.library.pages, args) } };
    if (state.library && name === "inspect_memory" && args.operation === "schema.inspect") {
      const { subject } = args.arguments as { subject: "note-types" | "entity-types" };
      return { answer: state.library[subject] };
    }
    if (state.collections && /^query_(records|plan_items)$/.test(name))
      return { answer: queryCollections(state.collections, name === "query_plan_items", args) };
    if (state.collections && name === "inspect_memory" && args.operation === "records.describe") {
      const { collection } = args.arguments as { collection: string };
      return { answer: describeCollection(state.collections, collection) };
    }
    if (state.library && name === "read_page" && args.page === "evermatter://map")
      return { answer: state.library.map };
    if (
      state.library &&
      name === "read_page" &&
      /^evermatter:\/\/map\/topic\//.test(String(args.page))
    )
      return {
        answer: state.library.byTopic?.[String(args.page).split("/").at(-1)!] ?? {
          error: { code: "NOT_FOUND" },
        },
      };
    if (name === "search_memory") return { answer: { result: state.viewerSearch ?? { hits: [] } } };
    if (name === "read_page")
      return {
        answer: state.viewerNotes?.[String(args.page)] ?? { error: { code: "NOT_FOUND" } },
      };
    // The filing view's read and the wake both answer the stage's record, unwrapped as a
    // real cell's door answers; a stage without one is refused as a cell without the filer
    // refuses the view.
    if (
      (name === "inspect_memory" && args.operation === "imports.status") ||
      (name === "manage_memory" && args.operation === "imports.file")
    ) {
      const fields = (args.arguments ?? {}) as Record<string, unknown>;
      const importId = String(fields.path).split("/")[1];
      const record = state.filing?.[importId];
      return { answer: record ?? { error: { code: "IMPORT_REQUEST_INVALID" } } };
    }
    if (name === "read_instructions" && args.section === "whats_new") {
      return { answer: { contract_version: "1", section: "whats_new", whats_new: state.whatsNew } };
    }
    if (name === "read_instructions" && args.section === "activity") {
      return {
        answer: {
          since: state.since,
          as_of: new Date().toISOString(),
          note_count: state.noteCount,
          events: state.events,
        },
      };
    }
    if (name !== "memory_settings") return { refused: `Unknown tool: '${name}'.` };
    const { change, reset, context } = args as {
      change?: { involvement: Level };
      reset?: string[];
      context?: "coding" | "conversation";
    };
    if (change || reset) {
      if (state.operator) return { answer: { error: { code: "PREFERENCE_OPERATOR_OVERRIDE" } } };
      state.levels[context!] = change
        ? change.involvement
        : context === "coding"
          ? "balanced"
          : "maximal";
    }
    // Home is no known coding client, so the cell answers it in the conversation context.
    return {
      answer: {
        settings: [
          {
            name: "involvement",
            value: state.levels.conversation,
            applies: "conversation",
            other_context: { coding: state.levels.coding },
          },
          { name: "notices", value: {}, applies: "every context" },
        ],
      },
    };
  }

  // Test control: GET or POST /__control/<tenant id> reads or patches that tenant's cell.
  const paddle = fakePaddle();
  const control = createHttpServer(async (request, response) => {
    if (await paddle(request, response)) return;
    const url = new URL(request.url ?? "/", "http://control.invalid");
    if (!url.pathname.startsWith("/__control/")) return json(response, 404, { error: "NOT_FOUND" });
    const state = cell(decodeURIComponent(url.pathname.slice("/__control/".length)));
    if (request.method === "POST") Object.assign(state, JSON.parse(await body(request)));
    return json(response, 200, state);
  });

  // Like the real gateway, which serves one app of one account only so many calls at a time and lets the next wait.
  const CALLS_AT_ONCE = 4;
  const serving = new Map<string, number>();
  const server = createServer(
    { key: options.key, cert: options.cert },
    async (request, response) => {
      try {
        const url = new URL(request.url ?? "/", "https://fake.invalid");
        if (request.method !== "POST" || url.pathname !== new URL(options.resource).pathname) {
          return json(response, 404, { error: "NOT_FOUND" });
        }
        const bearer = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
        const access = await findCloudOAuthAccessToken(digestSecret(bearer), [options.resource]);
        if (!access) return json(response, 401, { error: "ACCESS_TOKEN_INVALID" });
        const { tenantId } = access;
        while ((serving.get(tenantId) ?? 0) >= CALLS_AT_ONCE)
          await new Promise((resolve) => setTimeout(resolve, 20));
        // A caller who left has closed already, and its `close` event would never lower the count.
        if (response.destroyed) return;
        serving.set(tenantId, (serving.get(tenantId) ?? 0) + 1);
        response.once("close", () => serving.set(tenantId, serving.get(tenantId)! - 1));
        // Like the real cell's Streamable HTTP transport, a POST must accept both answer
        // formats. The real transport answers as JSON or as an event stream; this fake
        // always streams, and the integration tests' default fake answers as JSON.
        const accepts = (request.headers.accept ?? "").toLowerCase();
        if (!accepts.includes("application/json") || !accepts.includes("text/event-stream")) {
          return json(response, 406, { error: "NOT_ACCEPTABLE" });
        }
        const rpc = JSON.parse(await body(request));
        const state = cell(access.tenantId);
        const asked = JSON.stringify(rpc.params);
        while (state.libraryHeld && asked.includes(state.libraryHeld))
          await new Promise((resolve) => setTimeout(resolve, 50));
        const result = call(state, rpc.params.name, rpc.params.arguments ?? {});
        // Store the paste, then leave its HTTP response open until Home's deadline expires.
        if (rpc.params.name === "save_source" && state.dropPasteReceipt) return;
        const message = {
          jsonrpc: "2.0",
          id: rpc.id,
          result:
            "refused" in result
              ? { isError: true, content: [{ type: "text", text: result.refused }] }
              : { isError: false, structuredContent: result.answer, content: [] },
        };
        response.writeHead(200, { "content-type": "text/event-stream" });
        return response.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      } catch (error) {
        console.error("[fake-cell]", error);
        return json(response, 500, { error: "FAKE_CELL_ERROR" });
      }
    }
  );

  const listen = (target: Server, port: number) =>
    new Promise<void>((resolve) => target.listen(port, "127.0.0.1", () => resolve()));
  return Promise.all([listen(server, options.port), listen(control, options.controlPort)]).then(
    () => ({
      close: async () => {
        await Promise.all([
          new Promise<void>((done) => server.close(() => done())),
          new Promise<void>((done) => control.close(() => done())),
        ]);
      },
    })
  );
}
