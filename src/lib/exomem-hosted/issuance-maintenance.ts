import { executeExomemSql as sql } from "./db";

type IssuancePruneResult = {
  /** Records the log's prune function deleted, or null when the call failed. */
  records: number | null;
};

/**
 * Retention for the issuance log. The log's own prune function holds the 90-day
 * rule and its batch size, and deletes as the schema owner, because the web
 * app's role holds nothing on the log. A failed call is reported as null, never
 * as zero.
 */
export async function pruneIssuanceState(): Promise<IssuancePruneResult> {
  let records: number | null = null;
  try {
    const { rows } = await sql`/* exomem:prune-issuance-log */ SELECT exomem_prune_issuance_log() AS deleted`;
    records = Number(rows[0]?.deleted);
  } catch {
    console.error("exomem-issuance: log retention failed");
  }
  return { records };
}
