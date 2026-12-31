import { z } from "zod";
import type { EnvironmentSource } from "./cloud-config";
import type { CloudHomeDependencies } from "./cloud-home-mcp";
import { handleOwnedRead, SearchAnswer } from "./cloud-viewer";

/** Library stays hidden until its reads have answered from a Cloud memory and the page is approved. */
export function cloudLibraryEnabled(env: EnvironmentSource = process.env): boolean {
  return env.EXOMEM_CLOUD_LIBRARY_ENABLED?.trim().toLowerCase() === "true";
}

const PAGE_SIZE = 25;
const FILE_KINDS = [
  "image",
  "pdf",
  "docx",
  "xlsx",
  "email",
  "audio",
  "video",
  "html",
  "text",
] as const;
// The shape of the server's own type keys. An unknown type gives an empty list.
const TypeKey = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const View = z.discriminatedUnion("of", [
  z.strictObject({ of: z.literal("everything") }),
  z.strictObject({ of: z.literal("type"), type: TypeKey }),
  z.strictObject({ of: z.literal("sources"), file: z.enum(FILE_KINDS).optional() }),
  z.strictObject({ of: z.literal("evidence"), file: z.enum(FILE_KINDS).optional() }),
]);
export type LibraryView = z.infer<typeof View>;

const CountsBody = z.strictObject({
  tenantId: z.uuid().optional(),
  of: z.enum(["note-types", "entity-types", "relations"]),
});
const TopicsBody = z.strictObject({ tenantId: z.uuid().optional() });
const PagesBody = z.strictObject({
  tenantId: z.uuid().optional(),
  view: View,
  query: z.string().trim().min(1).max(2048).optional(),
  continuation: z.string().min(1).max(16_384).optional(),
});

const CountsAnswer = z
  .object({
    counts: z.string(),
    entries: z
      .array(
        z.object({
          key: z.string().min(1),
          label: z.string().nullish(),
          count: z.number().int().nonnegative().nullish(),
          attributes: z.object({ role: z.string().nullish() }).nullish(),
        })
      )
      .max(64),
    continuation: z.string().nullish(),
  })
  .transform((answer) => {
    const counted = answer.counts === "available";
    return {
      counted,
      // More types than one answer holds: a sum over them would be too small.
      complete: !answer.continuation,
      entries: answer.entries.map((entry) => ({
        key: entry.key,
        label: entry.label || null,
        role: entry.attributes?.role || null,
        count: counted ? (entry.count ?? null) : null,
      })),
    };
  });
export type LibraryCounts = z.infer<typeof CountsAnswer>;

const TopicsAnswer = z
  .object({
    state: z.string(),
    items: z
      .array(
        z.object({
          title: z.string().min(1),
          ref: z.string().min(1),
          anchor_kind: z.string().nullish(),
        })
      )
      .max(500),
    more: z.string().nullish(),
    continuation: z.string().nullish(),
  })
  .transform((answer) => ({
    ready: answer.state === "ready",
    complete: !answer.more && !answer.continuation,
    items: answer.items.map((item) => ({
      ref: item.ref,
      title: item.title,
      kind: item.anchor_kind || null,
    })),
  }));
export type LibraryTopics = z.infer<typeof TopicsAnswer>;

/** The server's words for a view. The browser never sends one of these arguments. */
function filtersOf(view: LibraryView): {
  types?: string[];
  tags?: ["evidence"];
  file_types?: string[];
} {
  if (view.of === "everything") return {};
  if (view.of === "type") return { types: [view.type] };
  return {
    ...(view.of === "sources" ? { types: ["source"] } : { tags: ["evidence"] as ["evidence"] }),
    ...(view.file ? { file_types: [view.file] } : {}),
  };
}

type LibraryOperation = "counts" | "topics" | "pages";

/** Library's three reads through the viewer's owner-bound bridge. */
export function handleCloudLibraryRequest(
  request: Request,
  operation: LibraryOperation,
  dependencies: CloudHomeDependencies = {}
): Promise<Response> {
  const shared = {
    surface: "library",
    operation,
    enabled: cloudLibraryEnabled(dependencies.env),
  } as const;
  if (operation === "counts")
    return handleOwnedRead(
      request,
      {
        ...shared,
        body: CountsBody,
        call: (body) => ({
          name: "inspect_memory",
          arguments: { operation: "schema.inspect", arguments: { subject: body.of, limit: 64 } },
        }),
        answer: CountsAnswer,
      },
      dependencies
    );
  if (operation === "topics")
    return handleOwnedRead(
      request,
      {
        ...shared,
        body: TopicsBody,
        call: () => ({ name: "read_page", arguments: { page: "evermatter://map" } }),
        answer: TopicsAnswer,
      },
      dependencies
    );
  return handleOwnedRead(
    request,
    {
      ...shared,
      body: PagesBody,
      call: (body) => ({
        name: "search_memory",
        arguments: {
          query: body.query ?? "",
          ...filtersOf(body.view),
          limit: PAGE_SIZE,
          detail: "compact",
          deep: false,
          ...(body.continuation ? { more: body.continuation } : {}),
          options: { graph_enrich: false },
        },
      }),
      answer: SearchAnswer,
    },
    dependencies
  );
}
