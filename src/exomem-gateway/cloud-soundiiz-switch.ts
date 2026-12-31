/**
 * The person's Home switch for sending playlists to Soundiiz, as the gateway applies it to one call.
 * Off, or a switch that could not be read, answers the call here and the cell never sees it.
 */
import { HOME_CONNECTED_SERVICES_ANCHOR } from "../lib/exomem/home-anchors";
import {
  exomemHomeUrl,
  exomemPublicBaseUrlFromEnv,
  personFacingAppOrigin,
} from "../lib/exomem-hosted/public-origin";
import type { CloudToolCall } from "./cloud-artifacts";
import { cloudToolRefusal, isEchoableId } from "./cloud-transfer-tools";

export type SoundiizSwitchRead = { on: true } | { on: false; answer: unknown | null };

/**
 * Reads the switch for a call that sends a playlist to Soundiiz. `answer` is the JSON-RPC message
 * for the caller, or null for a call whose id cannot be echoed: that one goes to the cell without a
 * grant, and the cell refuses it.
 */
export async function readSoundiizSwitch(
  call: CloudToolCall,
  tenantId: string,
  isOn: (tenantId: string) => Promise<boolean>
): Promise<SoundiizSwitchRead> {
  let error: Parameters<typeof cloudToolRefusal>[1];
  try {
    if (await isOn(tenantId)) return { on: true };
    const home = exomemHomeUrl(
      personFacingAppOrigin(exomemPublicBaseUrlFromEnv()),
      HOME_CONNECTED_SERVICES_ANCHOR
    );
    error = {
      code: "CONNECTED_SOURCE_NOT_TURNED_ON",
      message: `Sending playlists to Soundiiz is off for this memory, so nothing was sent. Only the owner of this memory can turn it on, signed in to Home: ${home}`,
      remediation: "see_message",
    };
  } catch {
    // The error could name the row, so only the event is logged.
    console.warn({ event: "exomem_cloud_gateway_soundiiz_switch_unknown" });
    error = {
      code: "CONNECTED_SOURCE_SWITCH_UNKNOWN",
      message:
        "Evermatter could not check whether sending playlists to Soundiiz is on for this memory, so nothing was sent. Try again in a minute.",
      remediation: "retry",
    };
  }
  return { on: false, answer: isEchoableId(call.id) ? cloudToolRefusal(call.id, error) : null };
}
