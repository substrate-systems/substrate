import { z } from "zod";
import { safeErrorResponse, exomemErrors, ExomemHostedError } from "./errors";
import { PRIVATE_NO_STORE_HEADERS, readBoundedJsonRequest } from "./http";
import { resolveExomemSession, validateMutationRequest } from "./sessions";
import {
  callCloudViewerTool,
  type CloudHomeDependencies,
  type CloudViewerToolCall,
  LIBRARY_LIMITS,
} from "./cloud-home-mcp";
import type { EnvironmentSource } from "./cloud-config";
import { ERROR_CODE_FORMAT } from "./error-code-format";

const HEADERS = { ...PRIVATE_NO_STORE_HEADERS, "referrer-policy": "no-referrer" };
const Timestamp = z.iso.datetime({ offset: true });
const Count = z.number().int().nonnegative();
const Identity = z.object({ instance: z.string(), definition_key: z.string() });

// The bounded cell map fixes these coverage states and transport ceilings.
const ViewerMap = z
  .object({
    state: z.enum(["complete", "partial", "unavailable"]),
    available: z.boolean(),
    reason: z.string().nullable(),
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
// The server places the map under `result`. A map that it calls unavailable is no answer.
const MapAnswer = z
  .object({ result: ViewerMap })
  .refine(({ result }) => result.available)
  .transform(({ result }) => result);

// A compact hit names its page by a short id. Only a page that the server cannot name keeps its path.
const PageHit = z
  .object({
    ref: z.string().min(1).nullish(),
    id: z.string().min(1).nullish(),
    path: z.string().min(1).nullish(),
    title: z.string().nullish(),
    type: z.string().nullish(),
    updated: z.string().nullish(),
    media_type: z.string().nullish(),
    excerpt: z.string().nullish(),
  })
  .transform((hit, context) => {
    const ref = hit.ref ?? hit.id ?? hit.path;
    if (!ref) {
      context.addIssue({ code: "custom", message: "a result names no page" });
      return z.NEVER;
    }
    return {
      ref,
      title: hit.title || null,
      type: hit.type || null,
      updated: hit.updated || null,
      media: hit.media_type || null,
      // An entity's folder names its kind, also from a folder inside it. The path itself stays here.
      folder: /(?:^|\/)Entities\/([^/]+)\/./.exec(hit.path ?? "")?.[1] ?? null,
      excerpt: hit.excerpt || null,
    };
  });
// A rule can withhold a page from this person. Its entry names no page and is not shown.
const WithheldHit = z.looseObject({ withheld: z.literal(true) }).transform(() => null);
/** The answer to a search that asked for so many results. */
export const searchAnswer = (asked: number) =>
  z
    .object({
      result: z.object({
        // The server fills free places with the entries of withheld pages.
        hits: z.array(z.union([WithheldHit, PageHit])).max(asked),
        continuation: z.string().nullish(),
        // One sentence for an assistant. It is there when the server could not search everything.
        notice: z.string().nullish(),
        more_may_match: z.boolean().nullish(),
        list_changed: z.boolean().nullish(),
      }),
    })
    .transform(({ result }) => ({
      hits: result.hits.filter((hit) => hit !== null),
      continuation: result.continuation ?? null,
      // A ranking that changed between two pages may repeat a match or miss one.
      partial: Boolean(result.notice) || result.list_changed === true || result.hits.includes(null),
      // The server's ranking ended before the matches did, and this question cannot show the rest.
      // A full answer that does not say whether there are more is not taken for the last one.
      cutOff: !result.continuation && (result.more_may_match ?? result.hits.length === asked),
    }));
/** The most results that the viewer and most lists of Library ask for. */
export const FULL_ANSWER = 25;
const SearchAnswer = searchAnswer(FULL_ANSWER);
export type ViewerSearch = z.infer<typeof SearchAnswer>;
// A read of part of a page names it by title and id, without its path.
const NoteReply = z.object({
  path: z.string().nullish(),
  title: z.string().nullish(),
  body: z.string(),
  // A rule can release only an excerpt of a page, and that reply has no frontmatter.
  frontmatter: z
    .object({
      summary: z.unknown().optional(),
      type: z.unknown().optional(),
      entity_type: z.unknown().optional(),
      updated: z.unknown().optional(),
      captured: z.unknown().optional(),
    })
    .nullish(),
  body_truncated: z.boolean().nullish(),
  // Only a page that a rule does not release in full carries its level.
  release_level: z.number().nullish(),
  notes: z.string().nullish(),
  notes_cut: z.string().nullish(),
  readings_note: z.string().nullish(),
});
const words = (value: unknown) => (typeof value === "string" && value ? value : null);

function shownNote(note: z.infer<typeof NoteReply>) {
  return {
    title: note.title || null,
    summary: words(note.frontmatter?.summary),
    // The page's own notes, such as a description, come beside the first part of a long text.
    notes: note.notes || null,
    notesCut: Boolean(note.notes_cut),
    body: note.body,
    leftOut:
      typeof note.release_level === "number"
        ? ("all_but_excerpt" as const)
        : note.body_truncated
          ? ("later_parts" as const)
          : note.readings_note
            ? ("readings" as const)
            : null,
  };
}
const ViewerNoteAnswer = NoteReply.transform((note) => ({
  path: note.path || null,
  ...shownNote(note),
}));
export type ViewerNote = z.infer<typeof ViewerNoteAnswer>;

/** Library's page of one note: also what it is and when it last changed, and no vault path. */
export const LibraryPageAnswer = NoteReply.transform((note) => ({
  ...shownNote(note),
  type: words(note.frontmatter?.type),
  kind: words(note.frontmatter?.entity_type),
  updated: words(note.frontmatter?.updated) ?? words(note.frontmatter?.captured),
}));
export type LibraryPage = z.infer<typeof LibraryPageAnswer>;

const MapBody = z.strictObject({ tenantId: z.uuid().optional() });
const SearchBody = z.strictObject({
  tenantId: z.uuid(),
  query: z.string().trim().min(1).max(2048),
  continuation: z.string().max(16_384).optional(),
});
/**
 * A page: its memory address, its short id or its path. The memory server gives other addresses,
 * such as a brief's, to views that are no page, and a read of one can write.
 */
export const PageRef = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (ref) =>
      // The server strips the ends of an address before it reads it, so they hold nothing here.
      !/^\s|\s$|\p{Cc}/u.test(ref) &&
      (/^(evermatter|exomem):\/\/memory\//.test(ref) || !/^[a-z][a-z0-9+.-]*:/i.test(ref))
  );
const ReadBody = z.strictObject({ tenantId: z.uuid(), ref: PageRef });
type ViewerOperation = "map" | "search" | "read";

/** This flag hides the new viewer until its cell command is available. */
export function cloudViewerEnabled(env: EnvironmentSource = process.env): boolean {
  return env.EXOMEM_CLOUD_VIEWER_ENABLED?.trim().toLowerCase() === "true";
}

function respond(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS });
}

/** The viewer shows no type and no date, so its answer holds neither. */
const ViewerSearchAnswer = SearchAnswer.transform((answer) => ({
  ...answer,
  hits: answer.hits.map(({ ref, title, excerpt }) => ({ ref, title, excerpt })),
}));

type OwnedBody = { tenantId?: string };

/** Which read ran, how it ended and how long it took. It never holds what was read or asked. */
function logRead(surface: string, operation: string, outcome: string, started: number): void {
  console.info({
    event: "exomem_cloud_read",
    surface,
    operation,
    outcome,
    ms: Math.round(performance.now() - started),
  });
}

/** The server's words for a topic that it does not have, and for a page. */
const NOT_THERE: ReadonlySet<string> = new Set(["NOT_FOUND", "REFERENCE_NOT_FOUND"]);

/**
 * One server-selected read for the signed-in owner. The body's schema is strict, so no browser
 * field can select a tool, and the session alone supplies the tenant.
 */
export async function handleOwnedRead<Body extends OwnedBody>(
  request: Request,
  read: {
    surface: "viewer" | "library" | "collections";
    operation: string;
    enabled: boolean;
    /** For a switch that is on for some accounts only. */
    enabledFor?: (tenantId: string) => boolean;
    body: z.ZodType<Body>;
    call: (body: Body) => CloudViewerToolCall;
    answer: z.ZodType | ((body: Body) => z.ZodType);
    /** The server's refusals that the page can act on, in Home's own words. */
    refusals?: Readonly<Record<string, string>>;
    /** What a view holds that the memory says it does not have. Without it, that is a failed read. */
    absent?: (body: Body) => unknown;
  },
  dependencies: CloudHomeDependencies = {}
): Promise<Response> {
  try {
    const hidden = () =>
      new ExomemHostedError({ code: "NOT_FOUND", status: 404, message: "not found" });
    if (!read.enabled) throw hidden();
    const session = await resolveExomemSession(request);
    if (read.enabledFor && !read.enabledFor(session.tenantId)) throw hidden();
    validateMutationRequest(request, session);
    const parsed = read.body.safeParse(await readBoundedJsonRequest(request, 24 * 1024));
    if (!parsed.success) throw exomemErrors.invalidRequest();
    // This value only detects an account change; the session always supplies authority.
    if (parsed.data.tenantId !== undefined && parsed.data.tenantId !== session.tenantId)
      throw new ExomemHostedError({
        code: "VIEWER_ACCOUNT_CHANGED",
        status: 403,
        message: "the account changed",
      });

    const started = performance.now();
    const unavailable = (outcome: string) => {
      logRead(read.surface, read.operation, outcome, started);
      return respond({ tenantId: session.tenantId, state: "unavailable" }, 503);
    };
    const answer = await callCloudViewerTool(
      session,
      read.call(parsed.data),
      dependencies,
      read.surface === "viewer" ? undefined : LIBRARY_LIMITS
    );
    if (answer.kind === "refused") {
      if (read.refusals && Object.hasOwn(read.refusals, answer.code)) {
        const refused = read.refusals[answer.code];
        logRead(read.surface, read.operation, refused, started);
        return respond({ tenantId: session.tenantId, state: "live", value: { refused } });
      }
      const absent = NOT_THERE.has(answer.code) ? read.absent?.(parsed.data) : undefined;
      if (absent !== undefined) {
        logRead(read.surface, read.operation, "absent", started);
        return respond({ tenantId: session.tenantId, state: "live", value: absent });
      }
      // The server's own fixed word for why: a question that it never answers looks like a busy one.
      return unavailable(ERROR_CODE_FORMAT.test(answer.code) ? answer.code : "refused");
    }
    if (answer.kind !== "result") return unavailable(answer.kind);
    const schema = typeof read.answer === "function" ? read.answer(parsed.data) : read.answer;
    const value = schema.safeParse(answer.value);
    if (!value.success) {
      // Each field once and without its position in a list: an issue's message can quote what
      // the memory server sent, and a list can hold hundreds of entries. Inside a collection the
      // names are the person's own, so only the first part is logged.
      const depth = read.surface === "collections" ? 1 : undefined;
      const named = value.error.issues.map(
        (issue) =>
          issue.path
            .filter((part) => typeof part === "string")
            .slice(0, depth)
            .join(".") || "whole answer"
      );
      const fields = [...new Set(named)];
      console.warn({
        event: "exomem_cloud_viewer_answer_shape",
        operation: read.operation,
        fields,
      });
      return unavailable("answer_shape");
    }
    logRead(read.surface, read.operation, "live", started);
    return respond({ tenantId: session.tenantId, state: "live", value: value.data });
  } catch (error) {
    const response = safeErrorResponse(error);
    for (const [key, value] of Object.entries(HEADERS)) response.headers.set(key, value);
    return response;
  }
}

/** The viewer's three reads. */
export function handleCloudViewerRequest(
  request: Request,
  operation: ViewerOperation,
  dependencies: CloudHomeDependencies = {}
): Promise<Response> {
  const shared = {
    surface: "viewer",
    operation,
    enabled: cloudViewerEnabled(dependencies.env),
  } as const;
  if (operation === "map")
    return handleOwnedRead(
      request,
      {
        ...shared,
        body: MapBody,
        call: () => ({
          name: "inspect_memory",
          arguments: { operation: "graph.map", arguments: { max_nodes: 200, max_edges: 400 } },
        }),
        answer: MapAnswer,
      },
      dependencies
    );
  if (operation === "search")
    return handleOwnedRead(
      request,
      {
        ...shared,
        body: SearchBody,
        call: (body) => ({
          name: "search_memory",
          arguments: {
            query: body.query,
            limit: 20,
            detail: "compact",
            deep: false,
            ...(body.continuation ? { more: body.continuation } : {}),
            options: { graph_enrich: false },
          },
        }),
        answer: ViewerSearchAnswer,
      },
      dependencies
    );
  return handleOwnedRead(
    request,
    {
      ...shared,
      body: ReadBody,
      call: (body) => ({
        name: "read_page",
        arguments: { page: body.ref, part: "text", options: { include_raw: false } },
      }),
      answer: ViewerNoteAnswer,
    },
    dependencies
  );
}
