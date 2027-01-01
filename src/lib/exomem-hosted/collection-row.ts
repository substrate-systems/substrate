/** What the memory server puts beside a row's own values. No collection can declare these names. */
const OWN = new Set([
  "collection_id",
  "record_id",
  "plan_id",
  "item_version",
  "inferred",
  "ambiguous",
]);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PAGE = /^[^\s/]+\.[0-9a-z]{4}$/;

export type CollectionRow = {
  /** The server finds a row by this one, and a plan's items name the one above them by it. */
  id: string | null;
  /** The page that holds the row, when it has one of its own. */
  page: string | null;
  values: Record<string, unknown>;
};

/**
 * One row as Home holds it. The server adds the short name of its page as `id`, or as `row_id` where
 * the row has an `id` of its own, and the moment of the last change as `changed`. What a collection
 * can declare stays in the values, and a page shows declared fields only.
 */
export function collectionRow(row: Record<string, unknown>): CollectionRow {
  const id = row.record_id ?? row.plan_id;
  const page = row.row_id ?? row.id;
  const isPage = typeof page === "string" && PAGE.test(page);
  // Without a `row_id`, such an `id` is the server's, also where the collection has the field empty.
  const servers = (name: string) =>
    OWN.has(name) || (name === "id" && isPage && row.row_id === undefined);
  return {
    id: typeof id === "string" && UUID.test(id) ? id : null,
    page: isPage ? page : null,
    values: Object.fromEntries(Object.entries(row).filter(([name]) => !servers(name))),
  };
}
