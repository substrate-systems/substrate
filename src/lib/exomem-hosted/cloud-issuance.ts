import type { ExomemSql } from "./db";

/**
 * Marks the issuance writes of the current transaction as made through the
 * application, so the access log's issued entries (migration 0120) show the
 * path of each write. The mark shows the path, not who made it: any database
 * role can set it, so it catches mistakes, not a compromised control plane.
 */
export async function markApplicationIssuance(tx: ExomemSql): Promise<void> {
  await tx`SELECT set_config('exomem.issuer', 'application', true)`;
}
