import { executeExomemSql as sql } from "./db";

// One run deletes at most this many expired ticket rows. A ticket row lives a day at most,
// so a minute-by-minute run clears any backlog far faster than rows arrive.
const TICKET_BATCH = 1000;

export type IssuancePruneResult = {
  /** Records the log's prune function deleted, or null when the call failed. */
  records: number | null;
  /** Expired download ticket rows deleted, or null when the delete failed. */
  tickets: number | null;
};

/**
 * Retention for the issuance log and the download ticket rows. The log's own
 * prune function holds the 90-day rule and its batch size, and deletes as the
 * schema owner, because the web app's role holds nothing on the log. Each part
 * is isolated: a failed part is reported as null, never as zero.
 */
export async function pruneIssuanceState(): Promise<IssuancePruneResult> {
  let records: number | null = null;
  try {
    const { rows } =
      await sql`/* exomem:prune-issuance-log */ SELECT exomem_prune_issuance_log() AS deleted`;
    records = Number(rows[0]?.deleted);
  } catch {
    console.error("exomem-issuance: log retention failed");
  }
  let tickets: number | null = null;
  try {
    const deleted = await sql`
      /* exomem:prune-download-tickets */
      DELETE FROM exomem_cloud_download_tickets
      WHERE id IN (
        SELECT id FROM exomem_cloud_download_tickets
        WHERE expires_at <= now() ORDER BY expires_at LIMIT ${TICKET_BATCH}
      )`;
    tickets = deleted.rowCount ?? 0;
  } catch {
    console.error("exomem-issuance: download ticket retention failed");
  }
  return { records, tickets };
}
