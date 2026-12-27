/**
 * The services that a person turned on in Home for sending, such as Soundiiz. A row means "on", so
 * everyone starts with them off. Only Home writes here; the gateway reads before it signs.
 */
import { executeExomemSql } from "./db";
import { gatewayLookup } from "./source-connections";

/** The one service with a switch. Its name is the cell's registry key. */
export const SOUNDIIZ = "soundiiz";

export async function soundiizIsOn(tenantId: string): Promise<boolean> {
  const { rows } = await executeExomemSql`
    /* exomem-cloud:read-soundiiz-switch */
    SELECT 1 FROM exomem_destination_switches
    WHERE tenant_id = ${tenantId}::uuid AND provider = ${SOUNDIIZ}
  `;
  return rows.length > 0;
}

/** The gateway's read. A failure or a slow database throws, and nothing is signed then. */
export function gatewaySoundiizIsOn(tenantId: string): Promise<boolean> {
  return gatewayLookup(() => soundiizIsOn(tenantId));
}

/**
 * Turns sending on; false when the account is closing or is not this person's. Turning on what is
 * on keeps its time. The tenant row is held, so a deletion that finishes at once leaves no row.
 */
export async function turnSoundiizOn(principal: {
  tenantId: string;
  userId: string;
}): Promise<boolean> {
  const { rows } = await executeExomemSql`
    /* exomem-cloud:turn-soundiiz-on */
    INSERT INTO exomem_destination_switches AS held (tenant_id, provider)
    SELECT id, ${SOUNDIIZ}::text FROM exomem_tenants
    WHERE id = ${principal.tenantId}::uuid AND owner_user_id = ${principal.userId}::uuid
      AND status NOT IN ('deletion_pending', 'deleted')
    FOR SHARE
    ON CONFLICT (tenant_id, provider) DO UPDATE SET turned_on_at = held.turned_on_at
    RETURNING held.tenant_id
  `;
  return rows.length > 0;
}

/** Turns sending off. The next call reads that; turning off what is off is not an error. */
export async function turnSoundiizOff(tenantId: string): Promise<void> {
  await executeExomemSql`
    /* exomem-cloud:turn-soundiiz-off */
    DELETE FROM exomem_destination_switches
    WHERE tenant_id = ${tenantId}::uuid AND provider = ${SOUNDIIZ}
  `;
}
