/**
 * Everything the consent page shows, decided on the server for one OAuth
 * authorization request and the browser's session. The page renders these
 * props and computes no state of its own.
 */

import { loadOwnerBillingAccount } from "./billing-account";
import {
  CLIENT_PLATFORM_SETTINGS_URLS,
  type ClientPlatform,
  type OAuthClientDisplayNameSource,
} from "./client-platforms";
import type { EnvironmentSource } from "./cloud-config";
import { isAcceptedCloudResource, loadExomemCloudResource } from "./cloud-config";
import { getOwnerCloudStatus, isFirstStart } from "./cloud-status";
import { consentStep, type ConsentStep } from "./consent-state";
import { executeExomemSql, findExomemSessionByDigest } from "./db";
import { known, unknown, type Known } from "./known";
import { isLoopbackRedirectDestination } from "./oauth-client-admission";
import {
  matchesOAuthConfirmationHandle,
  oauthFormNonceFromCookie,
  resolveOAuthContinuationToken,
  type OAuthContinuation,
} from "./oauth-continuity";
import { findOAuthClientIdentity, oauthClientDisplayName, redirectHost } from "./owner-apps";
import { marketplaceReviewerAccessEnabled } from "./reviewer-access";
import { tokenDigest } from "./security";
import { findLiveRecoverySession } from "./sign-in-factor-cookies";
import { isPrivateUseSchemeRedirect } from "../exomem/oauth-redirect";
import { publicScope } from "../exomem/oauth-scopes";

/** The app a request is from, as the consent page names and draws it. */
export type ConsentApp = {
  displayName: string;
  /** `displayNameClaimedByApp` says whether the name is the app's own claim. */
  displayNameSource: OAuthClientDisplayNameSource;
  platform: string | null;
  /** The request's redirect is loopback: the code goes to this computer. */
  loopback: boolean;
  /** The host this request's authorization code would be sent to, or the scheme (`ownScheme`). */
  redirectHost: string;
  /** The code goes to whichever app on the device owns the redirect's private-use scheme. */
  ownScheme: boolean;
  /**
   * For a CIMD client on an unlisted host (no known platform), the verified
   * host its client document was fetched from (the client_id URL's host): the
   * only vouch the client has. Null for every other client, including
   * allowlisted CIMD hosts, whose platform already names what Exomem verified.
   */
  vouchedHost: string | null;
};

export type ConsentView =
  // No live request to show: start again from the app. The app is named when this
  // browser's request still identifies it, and is null otherwise.
  | { step: "expired"; app: ConsentApp | null }
  | {
      step: ConsentStep;
      app: ConsentApp;
      scopes: string[];
      signedInEmail: string | null;
      /** A live grant already exists for this user, tenant, app and resource. */
      alreadyConnected: boolean;
      cellStarting: boolean;
      /** The cell starts for the first time, so the "ready" email is still to come. */
      firstStart: boolean;
      connectorSettingsUrl: Known<string, ConnectorSettingsReason>;
      /** What the page's forms send back to complete or decline this request. */
      confirmation: string;
      nonce: string;
      reviewerEnabled: boolean;
    };

export type ConsentViewInput = {
  confirmation: string | undefined;
  transactionCookie: string | undefined;
  formNonceCookie: string | undefined;
  sessionCookie: string | undefined;
};

export type ConnectorSettingsReason = "local_app" | "platform_unknown";

type Visitor = {
  effectiveState: string;
  sourceState: string;
  cellStarting: boolean;
  firstStart: boolean;
  email: string;
  alreadyConnected: boolean;
};

export async function loadConsentView(
  input: ConsentViewInput,
  env: EnvironmentSource = process.env
): Promise<ConsentView> {
  const nonce = oauthFormNonceFromCookie(input.formNonceCookie);
  const continuation = matchesOAuthConfirmationHandle(input.transactionCookie, input.confirmation)
    ? await resolveOAuthContinuationToken(input.transactionCookie)
    : null;
  if (!continuation) return { step: "expired", app: null };
  const [client, visitor] = await Promise.all([
    findOAuthClientIdentity(continuation.clientId),
    visitorFor(input.sessionCookie, continuation),
  ]);
  // The request was resolved against this client a moment ago; a client row
  // gone since then leaves nothing to name, so the request is over.
  if (!client) return { step: "expired", app: null };
  const loopback = isLoopbackRedirectDestination(continuation.redirectUri);
  const app: ConsentApp = {
    // The fallback name is the host this request's code goes to, not any other
    // redirect the client registered.
    ...oauthClientDisplayName(client, continuation.redirectUri),
    platform: client.platform,
    loopback,
    redirectHost: redirectHost(continuation.redirectUri),
    ownScheme: isPrivateUseSchemeRedirect(new URL(continuation.redirectUri)),
    vouchedHost:
      client.admissionMode === "cimd" && client.platform === null ? client.cimdHost : null,
  };
  // Without its form nonce this page cannot answer the request, but it still knows
  // which app to start again from.
  if (!nonce || !input.confirmation) return { step: "expired", app };
  return {
    step: consentStep(visitor),
    app,
    // The page shows what the app may do, under the Evermatter scope names on either path.
    scopes: continuation.scopes.map((scope) => publicScope(scope)),
    signedInEmail: visitor?.email ?? null,
    alreadyConnected: visitor?.alreadyConnected ?? false,
    cellStarting: visitor?.cellStarting ?? false,
    firstStart: visitor?.firstStart ?? false,
    connectorSettingsUrl: connectorSettingsUrl(client.platform, loopback, env),
    confirmation: input.confirmation,
    nonce,
    reviewerEnabled: reviewerSignInOffered(continuation.resource, env),
  };
}

/**
 * Whether this browser holds a live recovery session for an account pending enrolment: the
 * consent page then says "Sign in on Home to finish recovery" instead of offering sign-in, because
 * the account's grants and tokens stay refused until a new factor. A storage failure answers false,
 * so the page falls back to its signed-out view, as `visitorFor` does.
 */
export async function finishRecoveryFirst(
  recoverySessionCookie: string | undefined
): Promise<boolean> {
  try {
    return (await findLiveRecoverySession(recoverySessionCookie)) !== null;
  } catch {
    return false;
  }
}

/**
 * Whether the consent page offers the app reviewer's sign-in: only while reviewer
 * access is switched on, and only for a request to one of Exomem Cloud's own resources.
 */
export function reviewerSignInOffered(resource: string, env: EnvironmentSource): boolean {
  return (
    marketplaceReviewerAccessEnabled(env) &&
    isAcceptedCloudResource(loadExomemCloudResource(env), resource)
  );
}

// Whether the visitor has an Exomem, and in what state, decides what this page
// offers. Without it, "Continue" was rendered to everyone -- including someone
// arriving from a connector before they have ever redeemed their invitation, or
// before their first payment, for whom it can only ever end in a refusal.
async function visitorFor(
  sessionToken: string | undefined,
  continuation: OAuthContinuation
): Promise<Visitor | null> {
  if (!sessionToken) return null;
  const digest = tokenDigest(sessionToken);
  if (!digest) return null;
  try {
    const session = await findExomemSessionByDigest(digest);
    // A reviewer cookie from another connection is not consent authority for
    // this one. Offer fresh reviewer sign-in until its credential is bound.
    if (
      !session ||
      (session.reviewerCredentialId ?? null) !== (continuation.reviewerCredentialId ?? null)
    ) {
      return null;
    }
    const account = await loadOwnerBillingAccount(session.userId, session.tenantId);
    if (!account) return null;
    const [status, owner] = await Promise.all([
      getOwnerCloudStatus(session.tenantId),
      ownerFacts(session, continuation),
    ]);
    if (!owner) return null;
    return {
      effectiveState: account.effectiveState,
      sourceState: account.sourceState,
      cellStarting: status.state !== "ready",
      firstStart: isFirstStart(status),
      ...owner,
    };
  } catch {
    // Never let a storage failure decide the layout. Presenting the sign-in
    // paths to someone who is in fact signed in costs them one extra click;
    // presenting Continue to someone who is not is a dead end.
    return null;
  }
}

// `alreadyConnected` is the grant table's own uniqueness key (user, tenant,
// client, resource) among live grants: exactly the grant a Connect would
// update rather than create.
async function ownerFacts(
  session: { userId: string; tenantId: string },
  continuation: OAuthContinuation
): Promise<{ email: string; alreadyConnected: boolean } | null> {
  const { rows } = await executeExomemSql`
    /* exomem:consent-view-owner */
    SELECT exomem_users.email::text AS email,
           EXISTS (
             SELECT 1
             FROM exomem_oauth_grants AS oauth_grant
             JOIN exomem_oauth_clients AS client ON client.id = oauth_grant.client_id
             WHERE oauth_grant.user_id = exomem_users.id
               AND oauth_grant.tenant_id = ${session.tenantId}::uuid
               AND client.client_id = ${continuation.clientId}
               AND oauth_grant.resource = ${continuation.resource}
               AND oauth_grant.revoked_at IS NULL
           ) AS already_connected
    FROM exomem_users
    WHERE exomem_users.id = ${session.userId}::uuid
  `;
  const row = rows[0] as { email: string; already_connected: boolean } | undefined;
  return row ? { email: row.email, alreadyConnected: row.already_connected } : null;
}

/**
 * Where the app's own connector settings live, for "Connect after all" and setup's "Open".
 * Vendors move these pages, so `EXOMEM_CONNECTOR_SETTINGS_URLS`, a JSON object from client
 * platform to an https URL, replaces the address in the code. An entry that cannot be used is
 * logged and keeps the address in the code. A local app has no such page.
 */
export function connectorSettingsUrl(
  platform: string | null,
  loopback: boolean,
  env: EnvironmentSource = process.env
): Known<string, ConnectorSettingsReason> {
  if (loopback) return unknown("local_app");
  if (!platform || !Object.hasOwn(CLIENT_PLATFORM_SETTINGS_URLS, platform))
    return unknown("platform_unknown");
  const clientPlatform = platform as ClientPlatform;
  return known(
    configuredSettingsUrl(clientPlatform, env) ?? CLIENT_PLATFORM_SETTINGS_URLS[clientPlatform]
  );
}

function configuredSettingsUrl(platform: ClientPlatform, env: EnvironmentSource): string | null {
  const raw = env.EXOMEM_CONNECTOR_SETTINGS_URLS?.trim();
  if (!raw) return null;
  let urls: unknown;
  try {
    urls = JSON.parse(raw);
  } catch {
    return invalidConnectorSettings();
  }
  if (!urls || typeof urls !== "object" || Array.isArray(urls)) return invalidConnectorSettings();
  if (!Object.hasOwn(urls, platform)) return null;
  const value = (urls as Record<string, unknown>)[platform];
  // The page renders this as a link, so nothing but an https address is used.
  return typeof value === "string" && isHttpsUrl(value) ? value : invalidConnectorSettings();
}

function invalidConnectorSettings(): null {
  console.warn({ event: "exomem_connector_settings_invalid" });
  return null;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}
