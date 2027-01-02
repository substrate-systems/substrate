import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import YAML from "yaml";
import tools from "../../../contracts/memory-health-tools-v1.json";
import { proveMemoryRoundTrip, type MemoryHealthConfig } from "../memory-health";

type ToolList = Record<
  string,
  { required: string[]; properties: Record<string, { enum?: string[] }> }
>;
const TOOLS: ToolList = tools;
const TEMPLATE = "## Observations\n\n- [fact] Synthetic nonce: {{nonce}}. #health ^proof\n";
const KEPT = TEMPLATE.replace("{{nonce}}", "0c5f8a52-6a0e-4d0c-9c7e-2f1f5d8b7a11");
const MINUTE = 60_000;

type Cell = {
  /** The tools it offers; the copy of Evermatter's list unless a case renames one. */
  offers?: ToolList;
  body?: string;
  ageMs?: number;
  updated?: string;
  /** Takes a write and keeps the text from before it. */
  losesWrites?: boolean;
  /** Searches find the page's earlier version only. */
  staleIndex?: boolean;
  refuses?: boolean;
  textOnly?: boolean;
  hangs?: boolean;
};

/** The refusal for arguments that the list of tools does not allow, or null. */
function contractError(offers: ToolList, tool: string, sent: Record<string, unknown>) {
  const { required, properties } = offers[tool];
  if (required.some((field) => !(field in sent)))
    return { error: { code: "MISSING_ARGUMENT", message: "refused" } };
  for (const [field, value] of Object.entries(sent)) {
    const offered = properties[field];
    if (!offered || (offered.enum && !offered.enum.includes(String(value))))
      return { error: { code: "INVALID_ARGUMENT", message: "refused" } };
  }
  return null;
}

async function syntheticCell(options: Cell) {
  const offers = options.offers ?? TOOLS;
  let body = options.body ?? "An unprepared page.";
  let updated = options.updated ?? new Date(Date.now() - (options.ageMs ?? 0)).toISOString();
  let version = 1;
  let requests = 0;
  const calls: Array<{ name: string; sent: Record<string, unknown> }> = [];

  function answer(name: string, sent: Record<string, unknown>): Record<string, unknown> {
    const refused = contractError(offers, name, sent);
    if (refused) return refused;
    if (name === "read_page") return { id: `page.v${version}`, body, frontmatter: { updated } };
    if (name === "search_memory") {
      const id = `page.v${options.staleIndex ? version - 1 : version}`;
      const held = body.includes(String(sent.query));
      return { hits: [{ id: "other.v1" }, ...(held ? [{ id }] : [])] };
    }
    if (options.refuses || sent.note !== `page.v${version}`)
      return { error: { code: "STALE_EDIT", message: "refused" } };
    version += 1;
    if (!options.losesWrites) body = String(sent.body);
    updated = new Date().toISOString();
    return { id: `page.v${version}` };
  }

  /** As the real server does it: a search, and its refusal, one level deeper than the other tools. */
  function structured(name: string, sent: Record<string, unknown>) {
    const reply = answer(name, sent);
    return name === "search_memory" ? { result: reply } : reply;
  }

  const server = createServer(async (request, response) => {
    requests += 1;
    assert.equal(request.headers.authorization, "Bearer isolated-cell-bearer");
    if (request.method === "GET") {
      response.writeHead(405).end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk.toString();
    const message = JSON.parse(raw);
    if (options.hangs) return;
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    let result;
    if (message.method === "initialize") {
      result = {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "synthetic-cell", version: "1" },
      };
    } else {
      const { name, arguments: sent } = message.params;
      calls.push({ name, sent });
      result = offers[name]
        ? {
            content: [{ type: "text", text: "success" }],
            isError: false,
            ...(options.textOnly ? {} : { structuredContent: structured(name, sent) }),
          }
        : { content: [{ type: "text", text: `Unknown tool: '${name}'` }], isError: true };
    }
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config: MemoryHealthConfig = {
    url: `http://127.0.0.1:${address.port}/mcp`,
    bearer: "isolated-cell-bearer",
    page: "Synthetic health page",
    bodyTemplate: TEMPLATE,
    timeoutMs: 2000,
  };
  return {
    config,
    calls,
    names: () => calls.map((call) => call.name),
    requests: () => requests,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

async function withCell<T>(
  options: Cell,
  check: (cell: Awaited<ReturnType<typeof syntheticCell>>) => Promise<T>
): Promise<T> {
  const cell = await syntheticCell(options);
  try {
    return await check(cell);
  } finally {
    await cell.close();
  }
}

/** The list with one tool, or one field of it, under another name. */
function renamed(tool: string, field?: string): ToolList {
  const offers = structuredClone(TOOLS);
  if (field) {
    offers[tool].properties[`${field}_renamed`] = offers[tool].properties[field];
    delete offers[tool].properties[field];
  } else {
    offers[`${tool}_renamed`] = offers[tool];
    delete offers[tool];
  }
  return offers;
}

describe("memory functional proof at the MCP boundary", () => {
  it("writes a fresh nonce and reads it back, and the next run finds it", () =>
    withCell({}, async (cell) => {
      assert.equal(await proveMemoryRoundTrip(cell.config), true);
      assert.equal(await proveMemoryRoundTrip(cell.config), true);
      assert.deepEqual(cell.names(), [
        "read_page",
        "edit_note",
        "read_page",
        "read_page",
        "search_memory",
      ]);
      const written = String(cell.calls[1].sent.body);
      assert.ok(!written.includes("{{nonce}}"));
      assert.ok(written.includes(String(cell.calls[4].sent.query)));
    }));

  it("reads and finds the last nonce without a write while the text is not due", () =>
    withCell({ body: KEPT, ageMs: 46 * MINUTE }, async (cell) => {
      assert.equal(await proveMemoryRoundTrip(cell.config), true);
      assert.deepEqual(cell.names(), ["read_page", "search_memory"]);
    }));

  it("searches the last nonce before it writes the next one", () =>
    withCell({ body: KEPT, ageMs: 59 * MINUTE }, async (cell) => {
      assert.equal(await proveMemoryRoundTrip(cell.config), true);
      assert.deepEqual(cell.names(), ["read_page", "search_memory", "edit_note", "read_page"]);
      assert.ok(KEPT.includes(String(cell.calls[1].sent.query)));
    }));

  const writes: Record<string, Cell> = {
    "is dated in the future": { body: KEPT, ageMs: -60 * MINUTE },
    "has no readable time": { body: KEPT, updated: "" },
    "is not the configured text": { body: `${KEPT}\nMore.` },
    "is empty": { body: "" },
  };
  for (const [state, options] of Object.entries(writes)) {
    it(`writes when the text ${state}`, () =>
      withCell(options, async (cell) => {
        assert.equal(await proveMemoryRoundTrip(cell.config), true);
        assert.ok(cell.names().includes("edit_note"));
      }));
  }

  it("fails when the cell gives back older text than it took", () =>
    withCell({ losesWrites: true }, async (cell) => {
      assert.equal(await proveMemoryRoundTrip(cell.config), false);
    }));

  it("fails when a search finds only the page's earlier version", () =>
    withCell({ body: KEPT, staleIndex: true }, async (cell) => {
      assert.equal(await proveMemoryRoundTrip(cell.config), false);
    }));

  it("does not hide a failed search behind a write that worked", () =>
    withCell({ body: KEPT, ageMs: 59 * MINUTE, staleIndex: true }, async (cell) => {
      assert.equal(await proveMemoryRoundTrip(cell.config), false);
      assert.ok(cell.names().includes("edit_note"));
    }));

  it("fails on a refusal, which the server does not mark as an error", () =>
    withCell({ refuses: true }, async (cell) => {
      await assert.rejects(
        proveMemoryRoundTrip(cell.config),
        /HEALTH_MEMORY_REFUSED edit_note STALE_EDIT/
      );
    }));

  it("rejects success text without structured content before writing", () =>
    withCell({ textOnly: true }, async (cell) => {
      await assert.rejects(proveMemoryRoundTrip(cell.config));
      assert.deepEqual(cell.names(), ["read_page"]);
    }));

  it("aborts a stalled cell at the total budget without a retry", () =>
    withCell({ hangs: true }, async (cell) => {
      const started = performance.now();
      await assert.rejects(proveMemoryRoundTrip({ ...cell.config, timeoutMs: 100 }));
      assert.ok(performance.now() - started < 600);
      assert.equal(cell.requests(), 1);
    }));

  it(
    "writes, reads and searches on a real isolated server",
    { skip: !process.env.EXOMEM_HEALTH_TEST_CELL_CONFIG },
    async () => {
      const config = JSON.parse(
        await readFile(process.env.EXOMEM_HEALTH_TEST_CELL_CONFIG!, "utf8")
      ) as MemoryHealthConfig;
      assert.equal(new URL(config.url).hostname, "127.0.0.1");
      // A new template makes the first run write. The second proves the text that was kept, once it is indexed.
      config.bodyTemplate = config.bodyTemplate.replace("{{nonce}}", `{{nonce}} at ${Date.now()}`);
      assert.equal(await proveMemoryRoundTrip(config), true);
      await setTimeout(10_000);
      assert.equal(await proveMemoryRoundTrip(config), true);
    }
  );
});

describe("the copy of Evermatter's tools", () => {
  const COPY = "contracts/memory-health-tools-v1.json";
  const CHECK = "scripts/check-memory-health-tools.mjs";

  for (const [tool, { properties }] of Object.entries(TOOLS)) {
    it(`stops the check when ${tool} or a field of it is renamed`, async () => {
      for (const field of [undefined, ...Object.keys(properties)]) {
        await withCell({ offers: renamed(tool, field), body: KEPT, ageMs: 59 * MINUTE }, (cell) =>
          assert.rejects(
            proveMemoryRoundTrip(cell.config),
            /HEALTH_MEMORY_(REFUSED|TOOL_FAILED)/,
            `${tool} ${field}`
          )
        );
      }
    });
  }

  it("is compared with Evermatter's own list, where a renaming fails and an addition does not", async () => {
    const folder = await mkdtemp(join(tmpdir(), "memory-health-tools-"));
    const list = join(folder, "mcp_tool_schemas.json");
    const compare = async (offers: ToolList) => {
      const live = Object.entries(offers).map(([name, inputSchema]) => [name, { inputSchema }]);
      await writeFile(list, JSON.stringify(Object.fromEntries(live)));
      return promisify(execFile)(process.execPath, [CHECK, list]);
    };
    const changed = (change: (offers: ToolList) => void) => {
      const offers = structuredClone(TOOLS);
      change(offers);
      return compare(offers);
    };
    try {
      await changed((offers) => {
        offers.edit_note.properties.another_field = {};
        offers.edit_note.properties.action.enum!.push("another_action");
      });
      for (const [tool, { properties }] of Object.entries(TOOLS))
        for (const field of [undefined, ...Object.keys(properties)])
          await assert.rejects(compare(renamed(tool, field)), /no such (tool|field)/);
      await assert.rejects(
        changed((offers) => (offers.edit_note.properties.action.enum = ["rewrite_body"])),
        /no "replace_body"/
      );
      await assert.rejects(
        changed((offers) => offers.search_memory.required.push("query")),
        /now requires query/
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("is compared each week", async () => {
    const workflow = YAML.parse(
      await readFile(".github/workflows/exomem-instruction-blocks-drift.yml", "utf8")
    ) as { jobs: { check: { steps: Array<{ run?: string; if?: string }> } } };
    const step = workflow.jobs.check.steps.find((candidate) => candidate.run?.includes(CHECK));

    assert.match(step?.run ?? "", /evermatter\/main\/tests\/fixtures\/mcp_tool_schemas\.json/);
    // An earlier difference must not hide this one.
    assert.equal(step?.if, "${{ !cancelled() }}");
    assert.ok((await readFile(CHECK, "utf8")).includes(COPY));
  });
});
