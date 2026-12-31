import { z } from "zod";
import { safeErrorResponse, exomemErrors, ExomemHostedError } from "./errors";
import { PRIVATE_NO_STORE_HEADERS, readBoundedJsonRequest } from "./http";
import { resolveExomemSession, validateMutationRequest } from "./sessions";
import {
  callCloudViewerTool,
  type CloudHomeDependencies,
  type CloudViewerToolCall,
} from "./cloud-home-mcp";
import type { EnvironmentSource } from "./cloud-config";

const HEADERS = { ...PRIVATE_NO_STORE_HEADERS, "referrer-policy": "no-referrer" };
const Timestamp = z.iso.datetime({ offset: true });
const Count = z.number().int().nonnegative();
const Identity = z
  .object({ instance: z.string(), definition_key: z.string() })
  .catchall(z.unknown());

const MapAnswer = z.object({ result: z.unknown() });
// The bounded cell map fixes these coverage states and transport ceilings.
const ViewerMap = z
  .object({
    state: z.enum(["complete", "partial", "unavailable"]),
    available: z.boolean(),
    reason: z.string().nullable(),
    snapshot: z.record(z.string(), z.string()).nullable(),
    observed_at: Timestamp,
    nodes: z
      .array(
        z.object({
          node_key: z.string().min(1),
          kind: z.literal("file"),
          path: z.string().min(1),
          title: z.string(),
          source_hash: z.string().nullable(),
          incoming_edges: Count.nullable(),
          memory_ref: z.string().nullable(),
          page_type: z.string().nullable().optional(),
          origin_date: z.string().nullable().optional(),
          updated_date: z.string().nullable().optional(),
        })
      )
      .max(200),
    edges: z
      .array(
        z.object({
          edge_key: z.string(),
          src_key: z.string(),
          dst_key: z.string(),
          relation_type: z.string(),
          source_path: z.string(),
          relation_identity: Identity,
        })
      )
      .max(400),
    vocabulary: z
      .array(
        Identity.extend({
          description: z.string(),
          family: z.string(),
          direction: z.string(),
          presentation_role: z.string().nullable().optional(),
        })
      )
      .max(400),
    counts: z.object({
      eligible_nodes: Count.nullable(),
      eligible_edges: Count.nullable(),
      observed_nodes: Count,
      observed_edges: Count,
      drawn_nodes: Count,
      drawn_edges: Count,
    }),
    ranking_complete: z.boolean(),
    truncation: z.array(
      z.object({ stage: z.string(), reason: z.string(), limit: z.number().nullable() })
    ),
  })
  .superRefine((map, context) => {
    if (map.counts.drawn_nodes !== map.nodes.length || map.counts.drawn_edges !== map.edges.length)
      context.addIssue({ code: "custom", message: "drawing counts differ from returned items" });
    // Invalid drawing identities would crash placement or join unrelated notes; return unavailable instead.
    const keys = new Set(map.nodes.map((node) => node.node_key));
    if (
      keys.size !== map.nodes.length ||
      map.edges.some((edge) => !keys.has(edge.src_key) || !keys.has(edge.dst_key))
    )
      context.addIssue({ code: "custom", message: "drawing identities do not form one graph" });
    if (
      map.state === "partial" &&
      (map.counts.eligible_nodes !== null || map.counts.eligible_edges !== null)
    )
      context.addIssue({ code: "custom", message: "partial coverage cannot claim exact totals" });
  });
export type ViewerMapView = z.infer<typeof ViewerMap>;

// A compact hit names its page by a short id. Only a page that the server cannot name keeps its path.
const PageHit = z
  .object({
    ref: z.string().min(1).nullish(),
    id: z.string().min(1).nullish(),
    path: z.string().min(1).nullish(),
    title: z.string().nullish(),
    excerpt: z.string().nullish(),
  })
  .transform((hit, context) => {
    const ref = hit.ref ?? hit.id ?? hit.path;
    if (!ref) {
      context.addIssue({ code: "custom", message: "a result names no page" });
      return z.NEVER;
    }
    return { ref, title: hit.title || null, excerpt: hit.excerpt || null };
  });
const UnitHit = z
  .object({
    result_type: z.literal("semantic_unit"),
    parent_path: z.string().min(1),
    parent_title: z.string().nullish(),
    parent_ref: z.string().min(1).nullish(),
    excerpt: z.string(),
  })
  .transform((hit) => ({
    ref: hit.parent_ref ?? hit.parent_path,
    title: hit.parent_title || null,
    excerpt: hit.excerpt || null,
  }));
// A passage also passes as a page, so its own shape comes first.
const SearchAnswer = z
  .object({
    result: z.object({
      hits: z.array(z.union([UnitHit, PageHit])).max(20),
      continuation: z.string().nullish(),
      // One sentence for an assistant. It is there only when the server could not search everything.
      notice: z.string().nullish(),
    }),
  })
  .transform(({ result }) => ({
    hits: result.hits,
    continuation: result.continuation ?? null,
    partial: Boolean(result.notice),
  }));
export type ViewerSearch = z.infer<typeof SearchAnswer>;
const NoteAnswer = z
  .object({
    path: z.string(),
    title: z.string().nullish(),
    body: z.string(),
    frontmatter: z.object({ summary: z.unknown().optional() }),
    body_truncated: z.boolean().nullish(),
  })
  .transform((note) => ({
    path: note.path,
    title: note.title || null,
    summary: typeof note.frontmatter.summary === "string" ? note.frontmatter.summary : null,
    body: note.body,
    // A long text comes in parts, and this is the first one.
    firstPartOnly: note.body_truncated === true,
  }));
export type ViewerNote = z.infer<typeof NoteAnswer>;

const MapBody = z.strictObject({ tenantId: z.uuid().optional() });
const SearchBody = z.strictObject({
  tenantId: z.uuid(),
  query: z.string().trim().min(1).max(2048),
  continuation: z.string().max(16_384).optional(),
});
const ReadBody = z.strictObject({ tenantId: z.uuid(), ref: z.string().min(1).max(4096) });
type ViewerOperation = "map" | "search" | "read";

/** This flag hides the new viewer until its cell command is available. */
export function cloudViewerEnabled(env: EnvironmentSource = process.env): boolean {
  return env.EXOMEM_CLOUD_VIEWER_ENABLED?.trim().toLowerCase() === "true";
}

function respond(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS });
}

/** Three server-selected reads; no browser field can select a cell operation. */
export async function handleCloudViewerRequest(
  request: Request,
  operation: ViewerOperation,
  dependencies: CloudHomeDependencies = {}
): Promise<Response> {
  try {
    if (!cloudViewerEnabled(dependencies.env))
      throw new ExomemHostedError({ code: "NOT_FOUND", status: 404, message: "not found" });
    const session = await resolveExomemSession(request);
    validateMutationRequest(request, session);
    const body = await readBoundedJsonRequest(request, 24 * 1024);
    const parsed =
      operation === "map"
        ? MapBody.safeParse(body)
        : operation === "search"
          ? SearchBody.safeParse(body)
          : ReadBody.safeParse(body);
    if (!parsed.success) throw exomemErrors.invalidRequest();
    // This value only detects an account change; the session always supplies authority.
    if (parsed.data.tenantId !== undefined && parsed.data.tenantId !== session.tenantId)
      throw new ExomemHostedError({
        code: "VIEWER_ACCOUNT_CHANGED",
        status: 403,
        message: "the account changed",
      });

    let call: CloudViewerToolCall;
    if (operation === "map")
      call = {
        name: "inspect_memory",
        arguments: { operation: "graph.map", arguments: { max_nodes: 200, max_edges: 400 } },
      };
    else if (operation === "search") {
      const input = SearchBody.parse(parsed.data);
      call = {
        name: "search_memory",
        arguments: {
          query: input.query,
          limit: 20,
          detail: "compact",
          deep: false,
          ...(input.continuation ? { more: input.continuation } : {}),
          options: { graph_enrich: false },
        },
      };
    } else
      call = {
        name: "read_page",
        arguments: {
          page: ReadBody.parse(parsed.data).ref,
          part: "text",
          options: { include_raw: false },
        },
      };

    const answer = await callCloudViewerTool(session, call, dependencies);
    if (answer.kind !== "result")
      return respond({ tenantId: session.tenantId, state: "unavailable" }, 503);
    const value =
      operation === "map"
        ? ViewerMap.safeParse(MapAnswer.safeParse(answer.value).data?.result)
        : operation === "search"
          ? SearchAnswer.safeParse(answer.value)
          : NoteAnswer.safeParse(answer.value);
    if (!value.success) return respond({ tenantId: session.tenantId, state: "unavailable" }, 503);
    if (operation === "map" && "available" in value.data && !value.data.available)
      return respond({ tenantId: session.tenantId, state: "unavailable" }, 503);
    return respond({ tenantId: session.tenantId, state: "live", value: value.data });
  } catch (error) {
    const response = safeErrorResponse(error);
    for (const [key, value] of Object.entries(HEADERS)) response.headers.set(key, value);
    return response;
  }
}
