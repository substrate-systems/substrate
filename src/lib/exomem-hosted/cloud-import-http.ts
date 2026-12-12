import {
  CLOUD_IMPORT_RECIPIENT_PATH,
  cloudImportRecipientBinding,
} from "../exomem/cloud-import-contract";
import { loadExomemCloudResource } from "./cloud-config";
import { mintHomeAccessToken } from "./cloud-home-mcp";
import { cloudBearerChallenge } from "./cloud-oauth";
import {
  mutateCloudImport,
  readCloudImport,
  resolveCloudImportPrincipal,
  type CloudImportAction,
} from "./cloud-imports";
import { ExomemHostedError, safeErrorResponse } from "./errors";
import { readBoundedJsonRequest } from "./http";
import { resolveExomemSession } from "./sessions";

async function lookupImportRecipient(
  request: Request,
  principal: Awaited<ReturnType<typeof resolveCloudImportPrincipal>>,
  importId: string,
  signal: AbortSignal,
  fetchGateway: typeof fetch
) {
  const { mcpUrl, acceptedResources } = loadExomemCloudResource();
  const deadline = AbortSignal.any([request.signal, signal]);
  let authorization = request.headers.get("authorization");
  if (!authorization) {
    const session = await resolveExomemSession(request);
    if (session.tenantId !== principal.tenantId || session.userId !== principal.userId) return null;
    if (deadline.aborted) return null;
    const access = await mintHomeAccessToken(session, mcpUrl, acceptedResources, deadline);
    if ("refused" in access) return null;
    authorization = `Bearer ${access.token.reveal()}`;
  }
  if (deadline.aborted) return null;
  const url = new URL(CLOUD_IMPORT_RECIPIENT_PATH, mcpUrl);
  url.searchParams.set("import_id", importId);
  try {
    const reply = await fetchGateway(url, {
      headers: { authorization },
      redirect: "manual",
      cache: "no-store",
      signal: deadline,
    });
    if (!reply.ok) {
      await reply.body?.cancel().catch(() => undefined);
      return null;
    }
    const parsed = cloudImportRecipientBinding.safeParse(await readBoundedJsonRequest(reply, 512));
    return parsed.success ? parsed.data : null;
  } catch {
    // The cell may be restarting or unable to answer. A later poll can retry.
    return null;
  }
}

export async function handleCloudImportRequest(
  request: Request,
  action: CloudImportAction,
  importId?: string,
  fetchGateway = fetch
): Promise<Response> {
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
  try {
    const principal = await resolveCloudImportPrincipal(request);
    if (action === "status") {
      const observed = await readCloudImport(principal, importId, (id, signal) =>
        lookupImportRecipient(request, principal, id, signal, fetchGateway)
      );
      return Response.json({ import: observed }, { headers });
    }
    const body =
      action === "cancel" || action === "discard"
        ? undefined
        : await readBoundedJsonRequest(request, 2 * 1024 * 1024);
    const result = await mutateCloudImport(principal, action, body, importId);
    return Response.json(
      { import: result.import },
      { status: result.created ? 201 : 200, headers }
    );
  } catch (error) {
    const response = safeErrorResponse(error);
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    if (error instanceof ExomemHostedError && error.status === 401) {
      response.headers.set("www-authenticate", cloudBearerChallenge(loadExomemCloudResource()));
    }
    return response;
  }
}
