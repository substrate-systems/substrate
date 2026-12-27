/**
 * Home's switch for sending playlists to Soundiiz. Only the account's owner changes it, from a
 * signed-in Home: this route takes the session cookie and the page's proof, never a bearer token,
 * so an AI app can read about the switch and link to it but cannot move it.
 */
import { z } from "zod";
import type { SoundiizSwitch } from "../exomem/cloud-source-connection-contract";
import { soundiizOffered } from "./cloud-config";
import { errorResponse, respond, type CloudHomeDependencies } from "./cloud-home-mcp";
import { notOffered, offered } from "./cloud-home-source-connection";
import { soundiizIsOn, turnSoundiizOff, turnSoundiizOn } from "./destination-switches";
import { exomemErrors } from "./errors";
import { readBoundedJsonRequest } from "./http";
import { resolveExomemSession, validateMutationRequest } from "./sessions";

const Change = z.strictObject({ on: z.boolean() });

const answer = (on: boolean) => respond({ state: on ? "on" : "off" } satisfies SoundiizSwitch);

/** `GET` and `POST /api/exomem/cloud/home/soundiiz`. */
export async function handleHomeSoundiizRequest(
  request: Request,
  dependencies: Pick<CloudHomeDependencies, "env"> = {}
): Promise<Response> {
  try {
    const session = await resolveExomemSession(request);
    if (request.method === "GET") {
      const on = await soundiizIsOn(session.tenantId);
      // A person whose cell the setting no longer names can still turn it off.
      if (!on && !(await offered(session, dependencies, soundiizOffered))) throw notOffered();
      return answer(on);
    }
    validateMutationRequest(request, session);
    if (session.reviewerCredentialId) throw exomemErrors.entitlementDenied();
    const change = Change.safeParse(await readBoundedJsonRequest(request, 1024));
    if (!change.success) throw exomemErrors.invalidRequest();
    if (!change.data.on) {
      await turnSoundiizOff(session.tenantId);
      return answer(false);
    }
    if (!(await offered(session, dependencies, soundiizOffered))) throw notOffered();
    if (!(await turnSoundiizOn(session))) throw exomemErrors.entitlementDenied();
    return answer(true);
  } catch (error) {
    return errorResponse(error);
  }
}
