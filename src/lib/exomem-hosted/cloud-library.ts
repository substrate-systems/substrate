import { z } from "zod";
import type { EnvironmentSource } from "./cloud-config";
import type { CloudHomeDependencies, CloudViewerToolCall, LibraryFilters } from "./cloud-home-mcp";
import {
  FULL_ANSWER,
  handleOwnedRead,
  LibraryPageAnswer,
  PageRef,
  searchAnswer,
} from "./cloud-viewer";

/**
 * Library stays hidden until its reads have answered from a Cloud memory and the page is approved.
 * The switch is "true" for everyone, or a list of account IDs for a check in those accounts.
 */
export const cloudLibraryEnabled = (
  tenantId: string | null,
  env: EnvironmentSource = process.env
): boolean => isOnFor(tenantId, env.EXOMEM_CLOUD_LIBRARY_ENABLED);

/** Whether anyone has Library: a visitor without a session may then be asked to sign in. */
export const cloudLibraryReleased = (env: EnvironmentSource = process.env): boolean =>
  switchedOn(env.EXOMEM_CLOUD_LIBRARY_ENABLED).length > 0;

/** Collections and Plans have a switch of the same form. Library leads to them, so they need it too. */
export const cloudCollectionsEnabled = (
  tenantId: string | null,
  env: EnvironmentSource = process.env
): boolean =>
  cloudLibraryEnabled(tenantId, env) && isOnFor(tenantId, env.EXOMEM_CLOUD_COLLECTIONS_ENABLED);

export const cloudCollectionsReleased = (env: EnvironmentSource = process.env): boolean =>
  cloudLibraryReleased(env) && switchedOn(env.EXOMEM_CLOUD_COLLECTIONS_ENABLED).length > 0;

const switchedOn = (value: string | undefined): string[] =>
  (value ?? "")
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((name) => name && name !== "false");

function isOnFor(tenantId: string | null, value: string | undefined): boolean {
  const names = switchedOn(value);
  return names.includes("true") || (tenantId !== null && names.includes(tenantId));
}

/** The most that the server lists to one question. */
const WHOLE_QUESTION = 100;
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
// The shape of the server's own keys. A key that the memory does not know gives an empty list.
const Key = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/i);
const FileKind = z.enum(FILE_KINDS).optional();
const View = z.discriminatedUnion("of", [
  z.strictObject({ of: z.literal("everything") }),
  z.strictObject({ of: z.literal("newest") }),
  z.strictObject({ of: z.literal("type"), type: Key }),
  z.strictObject({ of: z.literal("entities"), kind: Key.optional() }),
  z.strictObject({ of: z.literal("files"), file: FileKind }),
  z.strictObject({ of: z.literal("sources"), file: FileKind }),
  z.strictObject({ of: z.literal("evidence"), file: FileKind }),
  z.strictObject({ of: z.literal("project"), key: Key }),
  z.strictObject({ of: z.literal("topic"), key: Key }),
]);
export type LibraryView = z.infer<typeof View>;

const CountsBody = z.strictObject({
  tenantId: z.uuid().optional(),
  of: z.enum(["note-types", "entity-types"]),
});
const PageBody = z.strictObject({ tenantId: z.uuid().optional(), ref: PageRef });
const TopicsBody = z.strictObject({
  tenantId: z.uuid().optional(),
  continuation: z.string().min(1).max(16_384).optional(),
});
const PagesBody = z
  .strictObject({
    tenantId: z.uuid().optional(),
    view: View,
    query: z.string().trim().min(1).max(2048).optional(),
    continuation: z.string().min(1).max(16_384).optional(),
    /** Only pages that were last changed on this day or before. */
    until: z.iso.date().optional(),
  })
  // What a search finds is in the order of its match, so a day cannot carry it on.
  .refine((body) => !(body.query && body.until))
  // The memory's own view of a topic takes neither a phrase nor a day.
  .refine((body) => body.view.of !== "topic" || !(body.query || body.until));
type PagesQuestion = z.infer<typeof PagesBody>;

const CountsAnswer = z
  .object({
    counts: z.string(),
    entries: z
      .array(
        z.object({
          key: z.string().min(1),
          label: z.string().nullish(),
          count: z.number().int().nonnegative().nullish(),
          attributes: z
            .object({ role: z.string().nullish(), folder: z.string().nullish() })
            .nullish(),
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
        folder: entry.attributes?.folder || null,
        count: counted ? (entry.count ?? null) : null,
      })),
    };
  });
export type LibraryCounts = z.infer<typeof CountsAnswer>;

/** The last part of a map entry's address is the key that a list is asked with. */
const keyOf = (ref: string) => Key.safeParse(ref.split(/[/:]/).at(-1)).data ?? null;

const TopicsAnswer = z
  .object({
    state: z.string(),
    items: z
      .array(
        z.object({
          kind: z.string(),
          title: z.string().min(1),
          description: z.string().nullish(),
          ref: z.string(),
          anchor_kind: z.string().nullish(),
        })
      )
      .max(500),
    continuation: z.string().nullish(),
  })
  .transform((answer) => {
    const of = (wanted: (item: (typeof answer.items)[number]) => boolean) =>
      answer.items.flatMap((item) => {
        const key = wanted(item) ? keyOf(item.ref) : null;
        return key ? [{ key, title: item.title, description: item.description || null }] : [];
      });
    return {
      ready: answer.state === "ready",
      continuation: answer.continuation || null,
      topics: of((item) => item.kind === "topic"),
      projects: of((item) => item.kind === "anchor" && item.anchor_kind === "project"),
    };
  });
export type LibraryTopics = z.infer<typeof TopicsAnswer>;
export type { LibraryPage } from "./cloud-viewer";
export type LibraryPages = z.infer<ReturnType<typeof searchAnswer>> & {
  /** The list trails the memory, so what was saved last can be missing. */
  behind?: boolean;
};

/** What a topic holds: the memory joins pages to it by more than a word on the page itself. */
const TopicAnswer = z
  .object({
    state: z.string(),
    stale: z.boolean().nullish(),
    items: z
      .array(
        z.object({
          kind: z.string(),
          title: z.string().nullish(),
          description: z.string().nullish(),
          ref: z.string().min(1),
          activity: z.string().nullish(),
        })
      )
      .max(WHOLE_QUESTION),
    continuation: z.string().nullish(),
  })
  .transform(
    (answer): LibraryPages => ({
      hits: answer.items.map((item) => ({
        ref: item.ref,
        title: item.title || null,
        type: item.kind,
        updated: item.activity || null,
        media: null,
        folder: null,
        excerpt: item.description || null,
      })),
      continuation: answer.continuation || null,
      partial: answer.state !== "ready",
      behind: answer.stale === true,
      cutOff: false,
    })
  );
const NO_PAGES: LibraryPages = { hits: [], continuation: null, partial: false, cutOff: false };

type SearchedView = Exclude<LibraryView, { of: "topic" }>;

/**
 * The server's words for a view. The browser never sends one of these arguments. The server answers
 * filters that it keeps an index for, such as a page's type, day, tags and project. By a field of
 * the page's own, such as `entity_type`, it refuses the question or opens every page for it.
 */
function filtersOf(view: SearchedView): LibraryFilters {
  switch (view.of) {
    case "everything":
      return {};
    case "newest":
      // What came in is not written by day; what a person's apps wrote from it is.
      return { filters: { $not: { "page.type": { $eq: "source" } } } };
    case "type":
      return { types: [view.type] };
    case "entities":
      // The folder in each answer tells the kinds apart, and the list leaves out the others.
      return { types: ["entity"] };
    case "project":
      return { projects: [view.key] };
    default:
      return {
        // Evidence is a source page with a tag of its own.
        types: ["source"],
        ...(view.of === "evidence" ? { tags: ["evidence"] } : {}),
        ...(view.of === "sources"
          ? { filters: { $not: { "page.tags": { $contains: "evidence" } } } }
          : {}),
        ...(view.file ? { file_types: [view.file] } : {}),
      };
  }
}

/** One question lists 100 pages at most; a list goes on from the day where the last one ended. */
function filtersUntil(view: SearchedView, until?: string): LibraryFilters {
  const given = filtersOf(view);
  if (!until) return given;
  const day = { "page.updated": { $lte: until } };
  return { ...given, filters: given.filters ? { $and: [given.filters, day] } : day };
}

/** One kind is a part of all entities, so that list asks for as many of them as it can get. */
const sizeOf = (view: SearchedView) =>
  view.of === "entities" && view.kind ? WHOLE_QUESTION : FULL_ANSWER;

function pagesCall({ view, query, until, continuation }: PagesQuestion): CloudViewerToolCall {
  const more = continuation ? { more: continuation } : {};
  if (view.of === "topic")
    return {
      name: "read_page",
      arguments: { page: `evermatter://map/topic/${view.key}`, ...more },
    };
  return {
    name: "search_memory",
    arguments: {
      query: query ?? "",
      ...filtersUntil(view, until),
      limit: sizeOf(view),
      // Only the full answer holds an entity's folder and a file's kind; a list of one type
      // has neither.
      detail: view.of === "type" ? "compact" : "full",
      deep: false,
      ...more,
      options: { graph_enrich: false },
    },
  };
}

type LibraryOperation = "counts" | "topics" | "pages" | "page";

/** Library's four reads through the viewer's owner-bound bridge. */
export function handleCloudLibraryRequest(
  request: Request,
  operation: LibraryOperation,
  dependencies: CloudHomeDependencies = {}
): Promise<Response> {
  const shared = {
    surface: "library",
    operation,
    enabled: cloudLibraryReleased(dependencies.env),
    enabledFor: (tenantId: string) => cloudLibraryEnabled(tenantId, dependencies.env),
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
        call: (body) => ({
          name: "read_page",
          arguments: {
            page: "evermatter://map",
            ...(body.continuation ? { more: body.continuation } : {}),
          },
        }),
        answer: TopicsAnswer,
      },
      dependencies
    );
  if (operation === "page")
    return handleOwnedRead(
      request,
      {
        ...shared,
        body: PageBody,
        call: (body) => ({
          name: "read_page",
          arguments: { page: body.ref, part: "text", options: { include_raw: false } },
        }),
        answer: LibraryPageAnswer,
        // A page that was deleted, or moved out of the memory.
        absent: () => null,
      },
      dependencies
    );
  return handleOwnedRead(
    request,
    {
      ...shared,
      body: PagesBody,
      call: pagesCall,
      answer: ({ view }) => (view.of === "topic" ? TopicAnswer : searchAnswer(sizeOf(view))),
      absent: ({ view }) => (view.of === "topic" ? NO_PAGES : undefined),
    },
    dependencies
  );
}
