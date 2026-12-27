import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { emitAccessEvent } from "@/lib/exomem-hosted/http";
import {
  type AuthorizationRefusalReason,
  OAuthProtocolError,
  parseAuthorizeParameters,
  validateAuthorizationRequest,
} from "@/lib/exomem-hosted/oauth";
import {
  type ApprovedOAuthContinuationClient,
  createOAuthContinuation,
  oauthConsentPath,
  resolveActiveOAuthClient,
  setOAuthContinuationCookie,
} from "@/lib/exomem-hosted/oauth-continuity";
import { isAcceptedCloudResource, loadExomemCloudResource } from "@/lib/exomem-hosted/cloud-config";
import { resolveCloudAuthorizationScope } from "@/lib/exomem-hosted/cloud-oauth";
import { clientNetworkKey, clientNetworkPrefixKey } from "@/lib/exomem-hosted/oauth-http";
import { registerAdmittedCimdClient } from "@/lib/exomem-hosted/oauth-store";
import { exomemPublicPageUrl, signInHostMoveTarget } from "@/lib/exomem-hosted/public-origin";
import {
  clientAddressKey,
  EXOMEM_RATE_LIMITS,
  takeExomemRateLimit,
} from "@/lib/exomem-hosted/rate-limit";
import { redirectUriApproved } from "@/lib/exomem-hosted/oauth-client-admission";
import { isPrivateUseSchemeRedirect } from "@/lib/exomem/oauth-redirect";
import { scopeRequiredMessage } from "@/lib/exomem/oauth-scopes";
import { oauthPathOf } from "@/lib/exomem-hosted/oauth-path-use";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type AuthorizeStage =
  | "ip_rate_limit"
  | "client_parameter_parsing"
  | "client_resolution"
  | "redirect_validation"
  | "post_callback";

type AuthorizeErrorClass = "error" | "non_error";
type AuthorizeRejectionStage = "client_resolution" | "redirect_validation";

/** What refused the request: the validator's six checks and the route's own. */
type AuthorizeRefusalReason =
  | AuthorizationRefusalReason
  | "parameters"
  | "response_type"
  | "scope_required"
  | "unknown_client"
  | "rate_limited"
  | "no_place";

// How the client was registered, named from the registry's own closed admission modes.
const CLIENT_KIND: Record<ApprovedOAuthContinuationClient["admissionMode"], string> = {
  pinned: "operator",
  cimd: "cimd",
  generic: "dynamic",
};

/**
 * One event for each authorize request that this route refuses or admits. It names the check and
 * the kind of client, and whether the request carried `resource`, `scope` and `offline_access`.
 * For a client that the operator registered it also names the platform, and for a CIMD client the
 * host that serves its metadata: both are public vendor values that the operator's allowlist
 * fixes. A dynamically registered client carries nothing beyond its kind, because its registrant
 * chose every value. The event never carries a client ID, redirect, state, scope text or identity.
 */
function emitAuthorizeEvent(input: {
  reason: AuthorizeRefusalReason | null;
  client: ApprovedOAuthContinuationClient | null;
  query: URLSearchParams | null;
  /** Every place was taken, so this start ended the oldest request of the busiest network. */
  displacedPending?: boolean;
}): void {
  const scope = input.query?.get("scope") ?? "";
  emitAccessEvent({
    event: input.reason ? "oauth.authorize.refused" : "oauth.authorize.admitted",
    outcome: input.reason ? "denied" : "succeeded",
    ...(input.reason ? { reason: input.reason } : {}),
    clientKind: input.client ? CLIENT_KIND[input.client.admissionMode] : "unknown",
    ...(input.client?.admissionMode === "pinned" && input.client.platform
      ? { clientPlatform: input.client.platform }
      : {}),
    ...(input.client?.admissionMode === "cimd" && input.client.cimdHost
      ? { clientMetadataHost: input.client.cimdHost }
      : {}),
    resourcePresent: input.query?.has("resource") ?? false,
    scopePresent: scope !== "",
    offlineAccessPresent: scope.split(" ").includes("offline_access"),
    ...(input.displacedPending ? { displacedPending: true } : {}),
  });
}

const SAFE_NODE_ERROR_CODES = new Set([
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "ENOTCONN",
  "EPIPE",
  "ETIMEDOUT",
]);
const POSTGRES_SQLSTATE = /^[0-9A-Z]{5}$/;

function error(): NextResponse {
  return NextResponse.json(
    { error: "invalid_request" },
    { status: 400, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } }
  );
}

/**
 * A client Exomem does not know, or no longer admits (a registration retired while its
 * owner waited for a place, say), cannot be sent back to its redirect: that address is
 * unverified. The person gets a page here that tells them to add Exomem to the app again.
 */
function unknownApp(): NextResponse {
  return NextResponse.redirect(exomemPublicPageUrl("/exomem/authorize/unknown-app"), {
    status: 303,
    headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}

function temporarilyUnavailable(): NextResponse {
  return NextResponse.json(
    { error: "temporarily_unavailable" },
    { status: 503, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } }
  );
}

function safeErrorCode(caught: unknown): string | undefined {
  if (!(caught instanceof Error)) return undefined;
  const code = (caught as Error & { code?: unknown }).code;
  if (typeof code !== "string") return undefined;
  return POSTGRES_SQLSTATE.test(code) || SAFE_NODE_ERROR_CODES.has(code) ? code : undefined;
}

function logOperationalFailure(stage: AuthorizeStage, caught: unknown): void {
  const errorClass: AuthorizeErrorClass = caught instanceof Error ? "error" : "non_error";
  const errorCode = safeErrorCode(caught);
  console.error({
    event: "exomem_oauth_authorize_operational_failure",
    stage,
    error_class: errorClass,
    ...(errorCode ? { error_code: errorCode } : {}),
  });
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function logAuthorizeRejection(
  stage: AuthorizeRejectionStage,
  redirectDiagnostics?: { requestedRedirectUri: string | null; approvedRedirectUris: string[] }
): void {
  console.error({
    event: "exomem_oauth_authorize_rejection",
    stage,
    ...(redirectDiagnostics
      ? {
          requested_redirect_present: redirectDiagnostics.requestedRedirectUri !== null,
          ...(redirectDiagnostics.requestedRedirectUri !== null
            ? { requested_redirect_sha256: sha256(redirectDiagnostics.requestedRedirectUri) }
            : {}),
          approved_redirects_sha256: redirectDiagnostics.approvedRedirectUris.map(sha256),
        }
      : {}),
  });
}

function parameter(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : null;
}

function callbackState(params: URLSearchParams): string | null {
  const state = parameter(params, "state");
  return state !== null && state.length <= 2048 ? state : null;
}

/**
 * Where a request that failed before consent goes when its redirect is an app's own scheme. The
 * redirect would launch whatever program on the person's computer registered that scheme, with the
 * request's `state` in its address and no page of ours between, and anyone can register a client
 * with such a redirect (RFC 9700 section 4.11.2). The person gets a page here instead.
 */
function cannotStart(): NextResponse {
  return NextResponse.redirect(exomemPublicPageUrl("/exomem/authorize/cannot-start"), {
    status: 303,
    headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}

function authorizationError(
  redirectUri: string,
  state: string | null,
  errorCode: "invalid_request" | "invalid_scope" | "temporarily_unavailable",
  errorDescription?: string
): NextResponse {
  try {
    const redirect = new URL(redirectUri);
    if (isPrivateUseSchemeRedirect(redirect)) return cannotStart();
    redirect.searchParams.set("error", errorCode);
    if (errorDescription) redirect.searchParams.set("error_description", errorDescription);
    if (state !== null) redirect.searchParams.set("state", state);
    const response = NextResponse.redirect(redirect, 303);
    response.headers.set("cache-control", "no-store");
    response.headers.set("referrer-policy", "no-referrer");
    return response;
  } catch {
    return error();
  }
}

function rateLimited(): NextResponse {
  return NextResponse.json(
    { error: "temporarily_unavailable" },
    {
      status: 429,
      headers: {
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "retry-after": "600",
      },
    }
  );
}

/**
 * The continuation cookies and the session cookie are host-only, and consent and sign-in
 * serve on the public base origin (`signInAppOrigin`), so an authorize request that
 * arrives on another host (a client holding metadata from before sign-in moved) goes to
 * that origin first. Authorize is a browser navigation, so the redirect is safe here,
 * unlike on the token endpoint.
 */
function onAnotherHost(request: Request, url: URL): NextResponse | null {
  const target = signInHostMoveTarget(request, url);
  return target ? NextResponse.redirect(target, 307) : null;
}

export async function GET(request: Request): Promise<NextResponse> {
  let callback: { redirectUri: string; state: string | null } | null = null;
  let stage: AuthorizeStage = "ip_rate_limit";
  let client: ApprovedOAuthContinuationClient | null = null;
  let query: URLSearchParams | null = null;
  const refuse = (reason: AuthorizeRefusalReason) => emitAuthorizeEvent({ reason, client, query });
  try {
    const url = new URL(request.url);
    const moved = onAnotherHost(request, url);
    if (moved) return moved;
    query = url.searchParams;
    // As on the register route: an IPv6 host owns a /64, so its key is the /64, and the /48 comes
    // second so that a request the /64 refuses never spends from it.
    const address = clientAddressKey(request) ?? "unavailable";
    const network = clientNetworkKey(address);
    const prefixKey = clientNetworkPrefixKey(address);
    const ipAllowed =
      (await takeExomemRateLimit(EXOMEM_RATE_LIMITS.oauthAuthorizeIp, network)) &&
      (prefixKey === null ||
        (await takeExomemRateLimit(EXOMEM_RATE_LIMITS.oauthAuthorizeIpv6Prefix, prefixKey)));
    if (!ipAllowed) {
      refuse("rate_limited");
      return rateLimited();
    }
    stage = "client_parameter_parsing";
    const clientId = parameter(url.searchParams, "client_id");
    if (!clientId || clientId.length > 2048) {
      refuse("unknown_client");
      return error();
    }
    stage = "client_resolution";
    // Item 4 / task 3.5 (design D2): resolveActiveOAuthClient
    // (oauth-continuity.ts) is the single resolver shared by initial admission
    // here and by every later re-validation of the continuation it mints.
    // `registerAdmittedCimdClient` inserts into the same `exomem_oauth_clients`
    // and admitted-CIMD-host tables that resolver reads.
    client = await resolveActiveOAuthClient(clientId);
    if (!client) {
      // A client we cannot admit may simply be one we have never met. Register it
      // when its host is allowlisted, then re-resolve so admission stays the single
      // authority on whether it is eligible -- registration grants a row, not access.
      //
      // Opportunistic on purpose: every failure here, including a rate-limit or
      // storage failure, must be indistinguishable from an unknown client. A 503
      // would tell an unauthenticated caller that the host was allowlisted and the
      // attempt got as far as our database.
      try {
        const registerAllowed = await takeExomemRateLimit(
          EXOMEM_RATE_LIMITS.oauthClientAutoRegisterIp,
          network
        );
        if (registerAllowed && (await registerAdmittedCimdClient(clientId))) {
          client = await resolveActiveOAuthClient(clientId);
        }
      } catch {
        client = null;
      }
    }
    if (!client) {
      logAuthorizeRejection("client_resolution");
      refuse("unknown_client");
      return unknownApp();
    }
    stage = "redirect_validation";
    const redirectUri = parameter(url.searchParams, "redirect_uri");
    if (!redirectUri || !redirectUriApproved(client.redirectUris, redirectUri)) {
      logAuthorizeRejection("redirect_validation", {
        requestedRedirectUri: redirectUri,
        approvedRedirectUris: client.redirectUris,
      });
      refuse("redirect");
      return error();
    }
    callback = { redirectUri, state: callbackState(url.searchParams) };
    stage = "post_callback";
    const parameters = parseAuthorizeParameters(url.searchParams);
    if (parameters.response_type !== "code") {
      refuse("response_type");
      return authorizationError(callback.redirectUri, callback.state, "invalid_request");
    }
    // A misconfigured Cloud deployment throws ExomemCloudConfigurationError
    // here, which the outer catch below turns into the bound client's
    // temporarily_unavailable callback.
    // A client that names an accepted resource keeps it (an existing connection re-authorizing
    // on its old host); any other request is checked against the advertised one and refused.
    const cloud = loadExomemCloudResource();
    const resource = isAcceptedCloudResource(cloud, parameters.resource)
      ? parameters.resource
      : cloud.mcpUrl;
    // D2: a Cloud-resource grant always carries both the read and the
    // write scope. An omitted scope receives both; a request naming only a
    // subset is refused with invalid_scope before validateAuthorizationRequest
    // runs, since that function's own rule accepts a subset.
    const scope = resolveCloudAuthorizationScope(parameters.scope ?? "");
    if (scope === null) {
      refuse("scope_required");
      return authorizationError(
        callback.redirectUri,
        callback.state,
        "invalid_scope",
        scopeRequiredMessage(oauthPathOf(request))
      );
    }
    const authorization = validateAuthorizationRequest({
      client: { clientId: client.clientId, redirectUris: client.redirectUris },
      resource,
      requestedResource: parameters.resource,
      redirectUri: parameters.redirect_uri,
      scope,
      state: parameters.state,
      codeChallenge: parameters.code_challenge,
      codeChallengeMethod: parameters.code_challenge_method,
    });
    // A continuation cookie left over from an earlier attempt used to refuse
    // this one outright, which made the browser that held it unable to start any
    // authorization at all: every retry produced the same `invalid_request`, and
    // the only escape was clearing site cookies by hand. That is the failure
    // that cost the 2026-08-22 promotion window.
    //
    // Superseding is also the safer of the two behaviours, not the more lenient
    // one. Refusing lets anyone who can make this browser touch /authorize plant
    // a continuation that locks the victim out until they clear cookies. The new
    // continuation below overwrites both cookies, so the planted transaction is
    // discarded rather than honoured; it stays unconsumed and expires on its own
    // TTL. Nothing is authorized here either way -- the holder still has to
    // submit the fresh consent form, with the matching form nonce, to mint a
    // code, and that nonce cookie is httpOnly.
    const transaction = await createOAuthContinuation({
      ...authorization,
      network: prefixKey ?? network,
    });
    if (!transaction) {
      refuse("no_place");
      return authorizationError(callback.redirectUri, callback.state, "temporarily_unavailable");
    }
    emitAuthorizeEvent({
      reason: null,
      client,
      query,
      displacedPending: transaction.displaced,
    });
    const response = NextResponse.redirect(
      exomemPublicPageUrl(oauthConsentPath(transaction.transaction)),
      303
    );
    response.headers.set("cache-control", "no-store");
    response.headers.set("referrer-policy", "no-referrer");
    setOAuthContinuationCookie(response, transaction);
    return response;
  } catch (caught) {
    if (caught instanceof OAuthProtocolError) refuse(caught.reason ?? "parameters");
    else logOperationalFailure(stage, caught);
    return callback
      ? authorizationError(
          callback.redirectUri,
          callback.state,
          caught instanceof OAuthProtocolError ? "invalid_request" : "temporarily_unavailable"
        )
      : caught instanceof OAuthProtocolError
        ? error()
        : temporarilyUnavailable();
  }
}
