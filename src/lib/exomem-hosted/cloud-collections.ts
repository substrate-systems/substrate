import { z } from "zod";
import type { CloudHomeDependencies, CollectionFilter } from "./cloud-home-mcp";
import { collectionRow } from "./collection-row";
import { cloudCollectionsEnabled, cloudCollectionsReleased } from "./cloud-library";
import { handleOwnedRead } from "./cloud-viewer";

/** The most rows, or groups without a filter, that the memory server gives in one answer. */
const MOST = 200;
/** With a filter it gives all of them at once, and it stops at this number itself. */
const MOST_GROUPS = 1000;

const tenantId = z.uuid().optional();
const Id = z.uuid();
const Of = z.enum(["collections", "plans"]);
/** The memory server refuses a field that the collection does not declare. */
const Field = z.string().regex(/^[^\p{Cc}]{1,128}$/u);
const Value = z.union([z.string().max(512), z.number(), z.boolean()]);
const Filter = z.union([
  z.strictObject({
    field: Field,
    op: z.enum(["eq", "icontains", "gte", "lte", "lt"]),
    value: Value,
  }),
  z.strictObject({ field: Field, op: z.literal("missing") }),
]);
const Days = z
  .strictObject({
    field: Field,
    /** The field also holds a time, so a day ends with its last moment. */
    timed: z.boolean(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
  })
  .refine(({ from, to }) => !from || !to || from <= to);
const Chosen = { filters: z.array(Filter).max(16).optional(), days: Days.optional() };
const Mark = z.string().min(1).max(16_384).optional();

const ListBody = z.strictObject({ tenantId, of: Of });
const FieldsBody = z.strictObject({ tenantId, id: Id });
const RowsBody = z.strictObject({
  tenantId,
  of: Of,
  id: Id,
  ...Chosen,
  sort: z.strictObject({ field: Field, descending: z.boolean() }).optional(),
  /** What a table shows. Without it, every field that the collection declares. */
  columns: z.array(Field).min(1).max(64).optional(),
  limit: z.number().int().min(1).max(MOST),
  continuation: Mark,
});
const Measure = z.union([
  z.strictObject({ op: z.literal("count") }),
  z.strictObject({ op: z.enum(["sum", "avg", "min", "max"]), field: Field }),
]);
const NumberBody = z.strictObject({ tenantId, id: Id, ...Chosen, measure: Measure });
const GroupsBody = z
  .strictObject({
    tenantId,
    id: Id,
    ...Chosen,
    by: z.strictObject({ field: Field, bucket: z.enum(["day", "week", "month"]).optional() }),
    measure: Measure,
    /** For a collection that the memory keeps in files: it counts by name, and nothing else. */
    plain: z.boolean().optional(),
    /** With the memory's longer time limit, after its short one was not enough. */
    long: z.boolean().optional(),
    continuation: Mark,
  })
  .refine(({ plain, long, by, measure, days, continuation }) =>
    plain
      ? !by.bucket && measure.op === "count" && !continuation && !long
      : // The typed question takes whole days of a field with times only where it groups by them.
        !days?.timed || (by.bucket && by.field === days.field)
  )
  // It reads a name with a dot as a field of the collection behind a link, which Home never asks for.
  .refine(
    ({ plain, by, measure, days, filters = [] }) =>
      plain ||
      ![by, days, ...filters, "field" in measure ? measure : null].some((part) =>
        part?.field.includes(".")
      )
  );
type Chosen = Pick<z.infer<typeof RowsBody>, "filters" | "days">;

/** What a page can act on. Every other refusal is an answer that Home cannot use. */
const REFUSALS = {
  // The typed question does not take this collection, field or value; the plain one may.
  QUERY_UNAVAILABLE: "plain_only",
  QUERY_FIELD_UNAVAILABLE: "plain_only",
  QUERY_VALUE_INVALID: "plain_only",
  QUERY_UNSUPPORTED: "plain_only",
  QUERY_GROUP_LIMIT: "too_many",
  QUERY_RESULT_TOO_LARGE: "too_many",
  QUERY_COST_LIMIT: "too_long",
  QUERY_TIMEOUT: "too_long",
  // The memory makes one long count at a time.
  QUERY_BUSY: "busy",
  INVALID_RECORD_QUERY_FIELD: "no_field",
  QUERY_FIELD_UNKNOWN: "no_field",
  STALE_RECORD_SNAPSHOT: "changed",
  STALE_PLAN_SNAPSHOT: "changed",
  INVALID_RECORD_CONTINUATION: "changed",
  INVALID_PLAN_CONTINUATION: "changed",
  QUERY_CURSOR_STALE: "changed",
  QUERY_CURSOR_INVALID: "changed",
  COLLECTION_NOT_FOUND: "absent",
} as const;
export type Refused = { refused: (typeof REFUSALS)[keyof typeof REFUSALS] };

const ListAnswer = z
  .object({
    collections: z
      .array(
        z.object({
          collection_id: z.uuid(),
          title: z.string().min(1),
          manifest_path: z.string(),
          lifecycle: z.string().nullish(),
          committed: z.number().int().nonnegative().nullish(),
        })
      )
      .max(1000),
    unreadable_manifests: z.array(z.unknown()).nullish(),
    truncated: z.object({ collections: z.boolean().nullish() }).nullish(),
  })
  .transform((answer) => ({
    partial: Boolean(answer.truncated?.collections || answer.unreadable_manifests?.length),
    collections: answer.collections
      .filter(({ lifecycle }) => !lifecycle || lifecycle === "active")
      .map(({ collection_id, title, manifest_path, committed }) => ({
        id: collection_id,
        title,
        // The folders between "Records" or "Planning" and the collection's own, never the path.
        folder: manifest_path.split("/").slice(2, -2).join(" / ") || null,
        count: committed ?? null,
      })),
  }));
export type CollectionList = z.infer<typeof ListAnswer>;

const FieldsAnswer = z
  .object({
    contract: z.object({ title: z.string().min(1), semantic_profile: z.string() }),
    natural_key: z.array(z.string()).nullish(),
    fields: z
      .record(
        z.string(),
        z.object({
          type: z.string(),
          unit: z.string().nullish(),
          description: z.string().nullish(),
        })
      )
      .nullish(),
    observed_values: z
      .record(
        z.string(),
        z.object({
          values: z.array(z.object({ value: z.unknown(), value_truncated: z.boolean().nullish() })),
          truncated: z.boolean().nullish(),
        })
      )
      .nullish(),
  })
  .transform((answer) => ({
    title: answer.contract.title,
    plan: answer.contract.semantic_profile === "planning",
    key: answer.natural_key ?? [],
    fields: Object.entries(answer.fields ?? {}).map(([name, field]) => {
      const observed = answer.observed_values ?? {};
      const seen = Object.hasOwn(observed, name) ? observed[name] : undefined;
      return {
        name,
        type: field.type,
        unit: field.unit || null,
        description: field.description || null,
        /** Every value that the field has, or null when they are many or not given in full. */
        values:
          seen && !seen.truncated && !seen.values.some((each) => each.value_truncated)
            ? seen.values.flatMap(({ value }) => (typeof value === "string" ? [value] : []))
            : null,
      };
    }),
  }));
export type CollectionFields = z.infer<typeof FieldsAnswer>;

const RowsAnswer = z
  .object({
    rows: z.array(z.record(z.string(), z.unknown())).max(MOST),
    total_matched: z.number().int().nonnegative(),
    continuation: z.string().nullish(),
    // A row that is too large for one answer comes as the parts of its text, one after the other.
    // The server counts its characters, of which JavaScript can hold one as two.
    fragment: z
      .object({ start: z.number(), end: z.number(), total: z.number(), text: z.string() })
      .nullish(),
  })
  .transform((answer) => ({
    total: answer.total_matched,
    continuation: answer.continuation || null,
    rows: answer.rows.map(collectionRow),
    part: answer.fragment ?? null,
  }));
export type CollectionRows = z.infer<typeof RowsAnswer>;

const Scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const Measured = z.number().nullish();
/** What a typed answer calls its two numbers. It refuses a name that the field has already. */
const ROWS = "home_rows";
const MEASURED = "home_measured";
const typedGroupsAnswer = (by: string) =>
  z
    .object({
      groups: z
        .array(z.record(z.string(), z.unknown()))
        .max(MOST_GROUPS)
        .transform((groups) => ({
          sent: groups.length,
          read: groups.flatMap((group) => {
            // A group of the rows without the field does not name it at all.
            const value = Scalar.safeParse((Object.hasOwn(group, by) ? group[by] : null) ?? null);
            const number = Measured.safeParse(group[MEASURED]);
            const rows = group[ROWS];
            return value.success && number.success && typeof rows === "number"
              ? [{ value: value.data, rows, measured: number.data ?? null }]
              : [];
          }),
        })),
      has_more: z.boolean(),
      next_cursor: z.string().nullish(),
      combined: z.unknown().optional(),
      flagged_rows: z.number().int().nonnegative().nullish(),
    })
    .transform((answer) => {
      // With a filter the server gives every group at once, and its cursor leads through the rows.
      const whole = answer.combined !== undefined && answer.combined !== null;
      return {
        groups: answer.groups.read,
        continuation: whole ? null : answer.next_cursor || null,
        // The server's own ceiling, past which no question gives the other groups, or a group that
        // Home cannot read: a chart of the rest would be wrong.
        cut:
          (!whole && answer.has_more && !answer.next_cursor) ||
          answer.groups.read.length < answer.groups.sent,
        /** Rows of the whole collection whose day no step can hold, whatever the filter. */
        undated: answer.flagged_rows ?? 0,
      };
    });
const PlainGroupsAnswer = z
  .object({
    aggregate: z.object({
      groups: z.array(z.object({ value: z.unknown(), count: z.number() })),
      truncated: z.boolean(),
    }),
  })
  .transform(({ aggregate }) => {
    const groups = aggregate.groups.flatMap(({ value, count }) => {
      const scalar = Scalar.safeParse(value ?? null);
      return scalar.success
        ? [{ value: scalar.data, rows: count, measured: count as number | null }]
        : [];
    });
    return {
      // The plain count gives them by name.
      groups: groups.sort((one, other) => other.rows - one.rows),
      continuation: null as string | null,
      cut: aggregate.truncated || groups.length < aggregate.groups.length,
      undated: 0,
    };
  });
export type CollectionGroups = z.infer<typeof PlainGroupsAnswer>;

const NumberAnswer = z
  .object({ total_matched: z.number(), aggregate: z.record(z.string(), z.unknown()) })
  .transform(({ total_matched, aggregate }, context) => {
    const { n, ...rest } = aggregate;
    const value = Measured.safeParse(rest.count ?? rest.sum ?? rest.avg ?? rest.min ?? rest.max);
    if (!value.success) {
      context.addIssue({ code: "custom", message: "no number", path: ["aggregate"] });
      return z.NEVER;
    }
    return {
      value: value.data ?? null,
      /** How many rows hold the number, and how many the filter finds. */
      held: typeof n === "number" ? n : total_matched,
      total: total_matched,
    };
  });
export type CollectionNumber = z.infer<typeof NumberAnswer>;

const dayAfter = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
/** A day ends where the next one begins: no last moment of it sorts after all others. */
const endOf = ({ field, to, timed }: NonNullable<Chosen["days"]>) =>
  to ? [{ field, op: timed ? "lt" : "lte", value: timed ? dayAfter(to) : to } as const] : [];

/** The filters of a plain question, the end of its days among them. */
const plainFilters = ({ filters, days }: Chosen): CollectionFilter[] =>
  [...(filters ?? []), ...(days?.timed ? endOf(days) : [])].map((filter) =>
    "value" in filter
      ? filter.op === "eq" && typeof filter.value === "string"
        ? // The plain "eq" takes "5 mg" and "5 ml" for one number; "in" compares the whole words.
          { column: filter.field, op: "in", value: [filter.value] }
        : { column: filter.field, op: filter.op, value: filter.value }
      : { column: filter.field, op: filter.op }
  );
const plainDays = (days: Chosen["days"]) =>
  days
    ? {
        date_column: days.field,
        ...(days.from && { date_from: days.from }),
        ...(days.to && !days.timed && { date_to: days.to }),
      }
    : {};

const specOf = (measure: z.infer<typeof Measure>) =>
  measure.op === "count" ? "count" : `${measure.op}:${measure.field}`;

type CollectionOperation = "list" | "fields" | "rows" | "groups" | "number";

/** The reads of collections and plans, through the viewer's owner-bound bridge. */
export function handleCloudCollectionsRequest(
  request: Request,
  operation: CollectionOperation,
  dependencies: CloudHomeDependencies = {}
): Promise<Response> {
  const shared = {
    surface: "collections",
    operation,
    enabled: cloudCollectionsReleased(dependencies.env),
    enabledFor: (tenant: string) => cloudCollectionsEnabled(tenant, dependencies.env),
    refusals: REFUSALS,
  } as const;
  if (operation === "list")
    return handleOwnedRead(
      request,
      {
        ...shared,
        body: ListBody,
        call: ({ of }) => ({
          name: of === "plans" ? "query_plan_items" : "query_records",
          arguments: {},
        }),
        answer: ListAnswer,
      },
      dependencies
    );
  if (operation === "fields")
    return handleOwnedRead(
      request,
      {
        ...shared,
        body: FieldsBody,
        call: ({ id }) => ({
          name: "inspect_memory",
          arguments: { operation: "records.describe", arguments: { collection: id } },
        }),
        answer: FieldsAnswer,
      },
      dependencies
    );
  if (operation === "rows")
    return handleOwnedRead(
      request,
      {
        ...shared,
        body: RowsBody,
        call: (body) => ({
          name: body.of === "plans" ? "query_plan_items" : "query_records",
          arguments: {
            collection: body.id,
            limit: body.limit,
            filters: plainFilters(body),
            ...(body.sort
              ? { sort_by: body.sort.field, descending: body.sort.descending }
              : body.of === "plans" && !body.columns && { sort_by: "title" }),
            ...(body.continuation && { more: body.continuation }),
            ...(body.columns && { columns: body.columns }),
            options: {
              ...plainDays(body.days),
              // What was finished and put away is still a part of its plan.
              ...(body.of === "plans" && { lifecycle: "all" }),
              // A plain question leaves out long texts. This option asks for them, and a plan, which
              // does not take it, gives them where an order is asked for.
              ...(!body.columns && body.of === "collections" && { detail: "full" }),
            },
          },
        }),
        answer: RowsAnswer,
      },
      dependencies
    );
  if (operation === "number")
    return handleOwnedRead(
      request,
      {
        ...shared,
        body: NumberBody,
        call: (body) => ({
          name: "query_records",
          arguments: {
            collection: body.id,
            filters: plainFilters(body),
            options: { aggregate: specOf(body.measure), ...plainDays(body.days) },
          },
        }),
        answer: NumberAnswer,
      },
      dependencies
    );
  return handleOwnedRead(
    request,
    {
      ...shared,
      body: GroupsBody,
      call: (body) => ({
        name: "query_records",
        arguments: body.plain
          ? {
              collection: body.id,
              filters: plainFilters(body),
              options: { aggregate: `group:${body.by.field}`, ...plainDays(body.days) },
            }
          : { collection: body.id, options: { query: typedGroups(body) } },
      }),
      answer: (body) => (body.plain ? PlainGroupsAnswer : typedGroupsAnswer(body.by.field)),
    },
    dependencies
  );
}

/** The grouped question that only the fast store answers: by size, or a date by its steps. */
function typedGroups(body: z.infer<typeof GroupsBody>) {
  const { by, measure, days } = body;
  const window = by.bucket && by.field === days?.field;
  const where = [
    ...(body.filters ?? []),
    ...(days?.from && !window ? [{ field: days.field, op: "gte", value: days.from }] : []),
    ...(days && !window ? endOf(days) : []),
  ];
  return {
    version: 1,
    ...(body.long && { execution_profile: "analytics" }),
    ...(where.length > 0 && { where: { all: where } }),
    group_by: [
      {
        ...by,
        ...(window && days.from && { from: days.from }),
        ...(window && days.to && { to: days.to }),
      },
    ],
    aggregates: {
      [ROWS]: { op: "count" },
      [MEASURED]: measure.op === "count" ? { op: "count" } : measure,
    },
    order_by: by.bucket
      ? [{ field: by.field, direction: "asc" }]
      : [{ field: MEASURED, direction: "desc" }],
    // With a filter all groups come at once, and the page would hold rows that nobody reads.
    page: {
      limit: where.length > 0 ? 1 : MOST,
      ...(body.continuation && { after: body.continuation }),
    },
  } as const;
}
