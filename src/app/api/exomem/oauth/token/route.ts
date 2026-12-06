import { NextResponse } from "next/server";
import { isAcceptedCloudResource, loadExomemCloudResource } from "@/lib/exomem-hosted/cloud-config";
import {
  assertGrantOwnsCloudCell,
  CloudPrincipalHasNoCellError,
} from "@/lib/exomem-hosted/cloud-oauth";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  isPkceVerifier,
  mintOpaqueTokenMaterial,
  OAuthProtocolError,
  pkceS256,
} from "@/lib/exomem-hosted/oauth";
import {
  clientNetworkKey,
  readOAuthForm,
  oauthNoStoreHeaders,
} from "@/lib/exomem-hosted/oauth-http";
import {
  findLiveRefreshTokenFamilyId,
  issueOAuthTokensFromCodeAtomic,
  oauthClientIsRegistered,
  refreshCimdMetadataState,
  registerAdmittedCimdClient,
  rotateOAuthRefreshTokenAtomic,
} from "@/lib/exomem-hosted/oauth-store";
import {
  clientAddressKey,
  EXOMEM_RATE_LIMITS,
  exomemRateLimitHasRoom,
  takeExomemRateLimit,
  type ExomemRateLimitRule,
} from "@/lib/exomem-hosted/rate-limit";
import { tokenDigest } from "@/lib/exomem-hosted/security";
import { publicScope } from "@/lib/exomem/oauth-scopes";
import type { OAuthPath } from "@/lib/exomem/oauth-paths";
import { oauthPathOf, recordLegacyOAuthPathUse } from "@/lib/exomem-hosted/oauth-path-use";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TOKEN_FIELDS = [
  "grant_type",
  "code",
  "client_id",
  "redirect_uri",
  "code_verifier",
  "resource",
  "refresh_token",
] as const;

function hasExactFields(form: Record<string, string>, fields: readonly string[]): boolean {
  const keys = Object.keys(form);
  return keys.length === fields.length && keys.every((key) => fields.includes(key));
}

type TokenRejectionStage =
  | "grant_type"
  | "code_fields"
  | "code_shape"
  | "code_exchange"
  | "refresh_fields"
  | "refresh_shape"
  | "refresh_rotation"
  | "refresh_metadata_unavailable"
  | "cloud_cell_missing"
  | "protocol_error"
  | "unhandled";

// `invalid_grant` is the correct answer to the caller and tells the operator
// nothing: a consumed code, an expired code, a PKCE mismatch, a redirect_uri
// mismatch and a fail-closed contract-state refusal are one response, one status
// and one access log line. On 2026-08-22 a real connector's exchange failed here
// and attributing it meant reading a seventy-line SQL predicate and querying rows
// by hand, because this route logged nothing at all -- while the sibling authorize
// and authorize/complete routes both name their rejection stage.
//
// Shape, never values. The code, the verifier, the refresh token and the client
// secret material stay out of the log; `client_id` is a public identifier that is
// already on every access log line, and the grant type is chosen by the caller.
function logTokenRejection(
  stage: TokenRejectionStage,
  diagnostics?: Record<string, boolean | number | string>
): void {
  console.error({
    event: "exomem_oauth_token_rejection",
    stage,
    ...(diagnostics ?? {}),
  });
}

function invalidGrant(
  stage: TokenRejectionStage,
  diagnostics?: Record<string, boolean | number | string>
): NextResponse {
  logTokenRejection(stage, diagnostics);
  return NextResponse.json(
    { error: "invalid_grant" },
    { status: 400, headers: oauthNoStoreHeaders() }
  );
}

// RFC 6749 section 5.2 names an unknown client `invalid_client`. MCP SDK
// clients register again only on that answer, so a client whose registration
// retired recovers by itself instead of retrying a dead client ID. A client ID
// is public: a CIMD ID is its host's URL, and a generic ID goes only to the
// client that registered it. Unknown and retired answer alike, so this tells a
// caller only whether the ID it sent still holds a registration.
async function refusedGrant(
  clientId: string,
  stage: TokenRejectionStage,
  diagnostics?: Record<string, boolean | number | string>
): Promise<NextResponse> {
  if (await oauthClientIsRegistered(clientId)) return invalidGrant(stage, diagnostics);
  logTokenRejection(stage, { ...diagnostics, client_registered: false });
  return NextResponse.json(
    { error: "invalid_client" },
    { status: 401, headers: oauthNoStoreHeaders() }
  );
}

type ConnectorMetadataRefetchOutcome = "refreshed" | "failed" | "rate_limited";

// The outcome only: the client ID and the refresh token stay out of this line,
// and the rejection line that follows a failure names the client.
function logConnectorMetadataRefetch(outcome: ConnectorMetadataRefetchOutcome): void {
  const record = { event: "exomem_oauth_connector_metadata_refetch", outcome };
  if (outcome === "refreshed") console.info(record);
  else console.warn(record);
}

// A connector's metadata document is cached for a day, and refresh needs it
// fresh. Without this, a ChatGPT connector stopped working a day after its last
// authorization. Fetch the document again, through the same allowlist, bounds
// and checks as at authorization, only for a live refresh token of that
// connector. Only failed fetches count against the client's limit: a success
// makes the metadata fresh, so the next refresh needs no fetch.
//
// `not_needed` means no live refresh token waits on this client's metadata, so
// the refusal stands. `fresh` means the metadata is fresh now, so rotate again:
// this request fetched it, or another request in the same herd did after this
// rotation was refused. `unavailable` means a live refresh token waits, and
// this server could not fetch the metadata now.
async function refetchConnectorMetadata(
  clientId: string,
  refreshDigest: Buffer
): Promise<"not_needed" | "fresh" | "unavailable"> {
  const failureLimit = EXOMEM_RATE_LIMITS.oauthConnectorMetadataRefetchFailureClient;
  try {
    const state = await refreshCimdMetadataState({ clientId, refreshDigest });
    if (state === "not_eligible") return "not_needed";
    if (state === "fresh") return "fresh";
    if (!(await exomemRateLimitHasRoom(failureLimit, clientId))) {
      logConnectorMetadataRefetch("rate_limited");
      return "unavailable";
    }
  } catch {
    return "unavailable";
  }
  const refreshed = await registerAdmittedCimdClient(clientId).then(
    (client) => client !== null,
    () => false
  );
  logConnectorMetadataRefetch(refreshed ? "refreshed" : "failed");
  if (refreshed) return "fresh";
  // The refresh is refused either way; a limiter error only loses one count.
  await takeExomemRateLimit(failureLimit, clientId).catch(() => false);
  return "unavailable";
}

// The refresh token is live and unspent; only the connector's metadata could
// not be fetched. MCP SDK clients keep their tokens on `server_error` and drop
// them on `invalid_grant`, so one upstream failure at a shared client's expiry
// must not make every one of its users connect again.
function connectorMetadataUnavailable(clientId: string): NextResponse {
  logTokenRejection("refresh_metadata_unavailable", { client_id: clientId });
  return NextResponse.json(
    {
      error: "server_error",
      error_description: "The client's metadata could not be fetched. Retry later.",
    },
    { status: 503, headers: oauthNoStoreHeaders() }
  );
}

function invalidRequest(
  stage: TokenRejectionStage,
  diagnostics?: Record<string, boolean | number | string>
): NextResponse {
  logTokenRejection(stage, diagnostics);
  return NextResponse.json(
    { error: "invalid_request" },
    { status: 400, headers: oauthNoStoreHeaders() }
  );
}

// Item 4 / task 3.5 (design D2): exact-resource binding. Codes and refresh
// tokens are honoured only for an accepted Cloud resource
// (move-cloud-to-evermatter-hosts D1); the store then binds the exchange to the
// code's or the family's own resource. A misconfigured Cloud deployment never
// matches, which returns the same invalid_request as any other mismatched resource.
function resolveRequestedResource(requested: string | undefined): string | null {
  if (!requested) return null;
  try {
    return isAcceptedCloudResource(loadExomemCloudResource(), requested) ? requested : null;
  } catch {
    return null;
  }
}

/**
 * Security review finding 7 (D2): a Cloud-resource token is issued only while
 * the grant's principal owns a non-deleted cell row. Called after a mint has
 * succeeded but before its material is revealed: on refusal, the minted (but
 * never revealed) token rows are orphaned, as with any other post-mint
 * admission failure in this route.
 */
async function assertCloudTokenIssuancePermitted(grantId: string): Promise<boolean> {
  try {
    await assertGrantOwnsCloudCell(grantId);
    return true;
  } catch (error) {
    if (error instanceof CloudPrincipalHasNoCellError) return false;
    throw error;
  }
}

function rateLimited(rule: ExomemRateLimitRule): NextResponse {
  return NextResponse.json(
    { error: "temporarily_unavailable" },
    {
      status: 429,
      headers: {
        ...oauthNoStoreHeaders(),
        "retry-after": String(rule.windowSeconds),
      },
    }
  );
}

function tokenResponse(input: {
  accessToken: string;
  refreshToken?: string;
  scopes: string[];
  path: OAuthPath;
}): NextResponse {
  return NextResponse.json(
    {
      access_token: input.accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      // Grants store the legacy names. The legacy path answers with them, so a connection that
      // holds the legacy issuer sees no change; the Evermatter path names the Evermatter scopes.
      scope: input.scopes.map((scope) => publicScope(scope, input.path)).join(" "),
      ...(input.refreshToken ? { refresh_token: input.refreshToken } : {}),
    },
    { headers: oauthNoStoreHeaders() }
  );
}

/**
 * The one limit on a network address here is the coarse ceiling on every call, taken before the
 * form is read: it bounds the work one network address can cause, and sits far above what the
 * assistants that share a network address send. A refused credential always gets its real 400 or
 * 401, never a 429 for the network address's other refusals: `invalid_client` tells an MCP client
 * to register again, and a stranger who shared an assistant's network address could otherwise
 * keep that answer from every user of the assistant. What bounds a guess is the credential's
 * 256-bit space, and a refresh token's own limit is per family.
 */
export async function POST(request: Request): Promise<NextResponse> {
  // A limiter error lets the call on.
  const withinCeiling = await takeExomemRateLimit(
    EXOMEM_RATE_LIMITS.oauthTokenIp,
    networkOf(request)
  ).catch(() => true);
  if (!withinCeiling) return rateLimited(EXOMEM_RATE_LIMITS.oauthTokenIp);
  const response = await exchange(request);
  if (response.ok) await recordLegacyOAuthPathUse(request, "token");
  return response;
}

function networkOf(request: Request): string {
  return clientNetworkKey(clientAddressKey(request) ?? "unavailable");
}

async function exchange(request: Request): Promise<NextResponse> {
  try {
    const form = await readOAuthForm(request, TOKEN_FIELDS, { ignoreUnrecognized: true });
    if (form.grant_type === "authorization_code") {
      // RFC 8707 section 2.2 lets the exchange omit `resource`; the token then keeps the
      // code's resource, as on refresh. Some MCP clients omit it.
      const resourceNamed = form.resource !== undefined;
      const resource = resourceNamed ? resolveRequestedResource(form.resource) : null;
      const fields = ["grant_type", "code", "client_id", "redirect_uri", "code_verifier"];
      if (
        !hasExactFields(form, resourceNamed ? [...fields, "resource"] : fields) ||
        !form.code ||
        !form.client_id ||
        !form.redirect_uri ||
        !form.code_verifier ||
        (resourceNamed && resource === null)
      )
        // The resource mismatch is the one a client gets wrong on its own, and it
        // is indistinguishable from a missing field without this.
        return invalidRequest("code_fields", {
          field_names: Object.keys(form).sort().join(",") || "none",
          resource_named: resourceNamed,
          resource_matches: resource !== null,
        });
      const codeDigest = tokenDigest(form.code);
      if (!codeDigest || !isPkceVerifier(form.code_verifier))
        return invalidGrant("code_shape", {
          code_wellformed: !!codeDigest,
          verifier_wellformed: isPkceVerifier(form.code_verifier),
        });
      const material = mintOpaqueTokenMaterial({ refreshAllowed: true });
      const issued = await issueOAuthTokensFromCodeAtomic({
        codeDigest,
        clientId: form.client_id,
        redirectUri: form.redirect_uri,
        resource,
        pkceChallenge: pkceS256(form.code_verifier),
        refreshDigest: material.refreshTokenDigest!,
        accessDigest: material.accessTokenDigest,
        accessExpiresAt: material.accessTokenExpiresAt,
      });
      // A null here is the whole admission predicate answering no: consumed or
      // expired code, redirect_uri or PKCE mismatch, revoked grant, blocked
      // account, or fail-closed contract state. It cannot say which without
      // re-querying, so it names the client and redirect it was asked about --
      // enough to find the code row by hand and evaluate the predicate against it.
      if (!issued)
        return refusedGrant(form.client_id, "code_exchange", {
          client_id: form.client_id,
          redirect_uri: form.redirect_uri,
        });
      if (!(await assertCloudTokenIssuancePermitted(issued.grantId)))
        return invalidGrant("cloud_cell_missing", { client_id: form.client_id });
      return tokenResponse({
        accessToken: material.accessToken.reveal(),
        ...(issued.refreshInserted ? { refreshToken: material.refreshToken!.reveal() } : {}),
        scopes: issued.scopes,
        path: oauthPathOf(request),
      });
    }
    if (form.grant_type === "refresh_token") {
      // RFC 8707 section 2.2 lets a refresh omit `resource`; the new token then
      // keeps its grant's resource. Go's golang.org/x/oauth2 never sends it on
      // refresh, so requiring it signed such clients out at every expiry.
      const resourceNamed = form.resource !== undefined;
      const resource = resourceNamed ? resolveRequestedResource(form.resource) : null;
      if (
        !hasExactFields(
          form,
          resourceNamed
            ? ["grant_type", "refresh_token", "client_id", "resource"]
            : ["grant_type", "refresh_token", "client_id"]
        ) ||
        !form.refresh_token ||
        !form.client_id ||
        (resourceNamed && resource === null)
      )
        return invalidRequest("refresh_fields", {
          field_names: Object.keys(form).sort().join(",") || "none",
          resource_named: resourceNamed,
          resource_matches: resource !== null,
        });
      const refreshDigest = tokenDigest(form.refresh_token);
      if (!refreshDigest) return invalidGrant("refresh_shape");
      // One live refresh token presented again and again writes a token row each time, so the
      // family it names is metered before the rotation, but only for a live token that this client
      // holds: a spent or foreign token that a thief replays cannot spend the family's limit. A
      // spent token inside the reuse interval is bounded by its own child cap instead. A code needs
      // no limit: its first presentation spends it.
      const familyId = await findLiveRefreshTokenFamilyId(refreshDigest, form.client_id);
      if (
        familyId !== null &&
        !(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.oauthTokenFamily, familyId))
      )
        return rateLimited(EXOMEM_RATE_LIMITS.oauthTokenFamily);
      const material = mintOpaqueTokenMaterial({ refreshAllowed: true });
      const rotate = () =>
        rotateOAuthRefreshTokenAtomic({
          refreshDigest,
          replacementRefreshDigest: material.refreshTokenDigest!,
          accessDigest: material.accessTokenDigest,
          accessExpiresAt: material.accessTokenExpiresAt,
          clientId: form.client_id!,
          resource,
        });
      // A rotation refused for stale metadata writes nothing, so the same
      // material can be tried again once the connector's metadata is fresh.
      let rotation = await rotate();
      if (!rotation) {
        const refetch = await refetchConnectorMetadata(form.client_id, refreshDigest);
        if (refetch === "unavailable") return connectorMetadataUnavailable(form.client_id);
        if (refetch === "fresh") rotation = await rotate();
      }
      // A spent token presented by its own client past the reuse interval is
      // refused but never revokes the family: a session that returns with a
      // token rotated while it was away loses only itself. This line, metadata
      // only, is the operator's sight of how stale the presentation was.
      if (rotation?.kind === "stale") {
        console.warn({
          event: "exomem_oauth_refresh_reuse_stale",
          client_id: form.client_id,
          family_id: rotation.familyId,
          spend_age_seconds: rotation.spendAgeSeconds,
        });
        return refusedGrant(form.client_id, "refresh_rotation", {
          client_id: form.client_id,
        });
      }
      if (!rotation)
        return refusedGrant(form.client_id, "refresh_rotation", { client_id: form.client_id });
      const issued = rotation;
      if (!(await assertCloudTokenIssuancePermitted(issued.grantId)))
        return invalidGrant("cloud_cell_missing", { client_id: form.client_id });
      // A reuse is the operator's only sight of lost replies and of sessions that
      // share one stored credential. The family ID names the family to revoke when
      // its reuses are unexplained; neither it nor the client ID is a credential.
      if (issued.refreshReused)
        console.info({
          event: "exomem_oauth_refresh_reused",
          client_id: form.client_id,
          family_id: issued.familyId,
          spend_age_seconds: issued.refreshReusedSpendAgeSeconds,
        });
      return tokenResponse({
        accessToken: material.accessToken.reveal(),
        refreshToken: material.refreshToken!.reveal(),
        scopes: issued.scopes,
        path: oauthPathOf(request),
      });
    }
    return invalidRequest("grant_type", {
      grant_type: form.grant_type?.slice(0, 64) ?? "absent",
    });
  } catch (error) {
    return error instanceof OAuthProtocolError
      ? invalidGrant("protocol_error")
      : invalidRequest("unhandled");
  }
}
