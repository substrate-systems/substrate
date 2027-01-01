import { createHmac } from "node:crypto";
import { NextResponse } from "next/server";
import { resolveApprovedCloudOAuthClient, type ApprovedCloudOAuthClient } from "./cloud-oauth";
import { mintAuthorizationCode, type AuthorizationCodeRecord } from "./oauth";
import {
  createAuthorizationTransaction,
  findPendingOAuthAuthorization,
  type PendingOAuthAuthorization,
} from "./oauth-store";
import {
  decryptSecret,
  controlPlaneKeyFromEnv,
  constantTimeSecretEqual,
  digestSecret,
  encryptSecret,
  generateExternalToken,
  tokenDigest,
} from "./security";
import { redirectUriApproved } from "./oauth-client-admission";
import { pendingAuthorizationNetworkDigest } from "./rate-limit";
import { STORED_READ, STORED_WRITE, type StoredScope } from "../exomem/oauth-scopes";
import {
  clearRenamedCookie,
  OAUTH_CONTINUITY_COOKIE,
  OAUTH_FORM_NONCE_COOKIE,
  renamedValue,
  setRenamedCookie,
} from "./renamed-cookies";

/** How long an authorization request lives; the consent page states it to the reader. */
export const OAUTH_TRANSACTION_TTL_MS = 10 * 60 * 1000;

export type OAuthContinuation = PendingOAuthAuthorization & { state: string };

function cookieValue(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  const part = header.split(";").find((value) => value.trim().startsWith(`${name}=`));
  return part ? part.slice(part.indexOf("=") + 1).trim() || null : null;
}

function continuationBinding(input: {
  transaction: string;
  formNonce: string;
  clientId: string;
  redirectUri: string;
  resource: string;
  stateDigest: Buffer;
  codeChallenge: string;
  scopes: string[];
}): Buffer {
  return createHmac("sha256", controlPlaneKeyFromEnv())
    .update("exomem-oauth-continuation:v1\0", "utf8")
    .update(input.transaction, "utf8")
    .update("\0", "utf8")
    .update(input.formNonce, "utf8")
    .update("\0", "utf8")
    .update(input.clientId, "utf8")
    .update("\0", "utf8")
    .update(input.redirectUri, "utf8")
    .update("\0", "utf8")
    .update(input.resource, "utf8")
    .update("\0", "utf8")
    .update(input.stateDigest)
    .update("\0", "utf8")
    .update(input.codeChallenge, "utf8")
    .update("\0", "utf8")
    .update([...input.scopes].sort().join(" "), "utf8")
    .digest();
}

export async function createOAuthContinuation(input: {
  clientId: string;
  redirectUri: string;
  resource: string;
  scopes: string[];
  state: string;
  codeChallenge: string;
  offlineAccess: boolean;
  /** The caller's network, from `clientNetworkPrefixKey` or `clientNetworkKey`. */
  network: string;
}): Promise<{ transaction: string; formNonce: string; displaced: boolean } | null> {
  const transaction = generateExternalToken();
  const formNonce = generateExternalToken();
  const expiresAt = new Date(Date.now() + OAUTH_TRANSACTION_TTL_MS);
  const scopes = [...input.scopes, ...(input.offlineAccess ? ["offline_access"] : [])];
  const transactionDigest = digestSecret(transaction);
  const stateDigest = digestSecret(input.state);
  const binding = continuationBinding({
    transaction,
    formNonce,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    resource: input.resource,
    stateDigest,
    codeChallenge: input.codeChallenge,
    scopes,
  });
  const created = await createAuthorizationTransaction({
    transactionDigest,
    stateDigest,
    stateEnvelope: encryptSecret(
      JSON.stringify({
        version: 1,
        state: input.state,
        transactionDigest: transactionDigest.toString("base64url"),
        continuationBinding: binding.toString("base64url"),
        purpose: "oauth_authorization_continuation",
        clientId: input.clientId,
        redirectUri: input.redirectUri,
        resource: input.resource,
        stateDigest: stateDigest.toString("base64url"),
        codeChallenge: input.codeChallenge,
      })
    ),
    formNonceDigest: digestSecret(formNonce),
    continuationBinding: binding,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    resource: input.resource,
    scopes,
    pkceChallenge: input.codeChallenge,
    expiresAt,
    networkDigest: pendingAuthorizationNetworkDigest(input.network),
  });
  return created ? { transaction, formNonce, displaced: created.displaced } : null;
}

const CONTINUATION_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: "lax",
  path: "/",
} as const;

export function setOAuthContinuationCookie(
  response: NextResponse,
  continuation: { transaction: string; formNonce: string }
): void {
  const options = {
    ...CONTINUATION_COOKIE_OPTIONS,
    maxAge: Math.floor(OAUTH_TRANSACTION_TTL_MS / 1000),
  };
  // The former names stay untouched: reads take the current name first, and a former cookie
  // expires with its own transaction or when this one completes and clears both names.
  setRenamedCookie(response, OAUTH_CONTINUITY_COOKIE, continuation.transaction, options, false);
  setRenamedCookie(response, OAUTH_FORM_NONCE_COOKIE, continuation.formNonce, options, false);
}

export function clearOAuthContinuationCookie(response: NextResponse): void {
  clearRenamedCookie(response, OAUTH_CONTINUITY_COOKIE, CONTINUATION_COOKIE_OPTIONS);
  clearRenamedCookie(response, OAUTH_FORM_NONCE_COOKIE, CONTINUATION_COOKIE_OPTIONS);
}

export function oauthFormNonceFromCookie(value: string | undefined): string | null {
  return value && tokenDigest(value) ? value : null;
}

export function oauthFormNonceFromRequest(request: Request): string | null {
  return oauthFormNonceFromCookie(
    renamedValue(OAUTH_FORM_NONCE_COOKIE, (name) => cookieValue(request, name)) ?? undefined
  );
}

export function oauthContinuationDigest(request: Request): Buffer | null {
  const transaction = oauthContinuationToken(request);
  return transaction ? tokenDigest(transaction) : null;
}

export function oauthContinuationToken(request: Request): string | null {
  return renamedValue(OAUTH_CONTINUITY_COOKIE, (name) => cookieValue(request, name));
}

function oauthConfirmationHandle(transaction: string): string {
  return digestSecret(transaction).toString("base64url");
}

/** The consent page for one OAuth transaction. Every return to that page uses this path. */
export function oauthConsentPath(transaction: string): string {
  return `/exomem/authorize?confirmation=${encodeURIComponent(oauthConfirmationHandle(transaction))}`;
}

/**
 * The consent page when this browser holds a live OAuth transaction, otherwise null.
 * Derived from the httpOnly continuation cookie only, so no caller can choose the target.
 */
export async function liveOAuthConsentPath(request: Request): Promise<string | null> {
  const transaction = oauthContinuationToken(request);
  if (!transaction) return null;
  return (await resolveOAuthContinuationToken(transaction)) ? oauthConsentPath(transaction) : null;
}

export function matchesOAuthConfirmationHandle(
  transaction: string | null | undefined,
  handle: string | null | undefined
): boolean {
  return (
    !!transaction &&
    !!handle &&
    constantTimeSecretEqual(oauthConfirmationHandle(transaction), handle)
  );
}

export type ApprovedOAuthContinuationClient = Pick<
  ApprovedCloudOAuthClient,
  "clientId" | "redirectUris" | "admissionMode" | "platform" | "cimdHost"
>;

// An OAuth continuation is re-validated with the same client resolver that
// admitted it at /authorize, at every later use (the invite POST,
// /authorize/complete and the access-redeem routes all call
// resolveOAuthContinuation below), so a client that lost Cloud admission after
// its continuation was minted cannot complete it.
export async function resolveActiveOAuthClient(
  clientId: string
): Promise<ApprovedOAuthContinuationClient | null> {
  return resolveApprovedCloudOAuthClient(clientId);
}

export async function resolveOAuthContinuation(
  request: Request
): Promise<OAuthContinuation | null> {
  return resolveOAuthContinuationToken(oauthContinuationToken(request));
}

export async function resolveOAuthContinuationToken(
  transaction: string | null | undefined
): Promise<OAuthContinuation | null> {
  const digest = transaction ? tokenDigest(transaction) : null;
  if (!digest) return null;
  const pending = await findPendingOAuthAuthorization(digest);
  if (!pending) return null;
  try {
    const value = JSON.parse(decryptSecret(pending.stateEnvelope).reveal()) as {
      state?: unknown;
      transactionDigest?: unknown;
      continuationBinding?: unknown;
      purpose?: unknown;
      clientId?: unknown;
      redirectUri?: unknown;
      resource?: unknown;
      stateDigest?: unknown;
      codeChallenge?: unknown;
    };
    if (
      typeof value.state !== "string" ||
      !value.state ||
      typeof value.transactionDigest !== "string" ||
      typeof value.continuationBinding !== "string" ||
      value.purpose !== "oauth_authorization_continuation" ||
      value.clientId !== pending.clientId ||
      value.redirectUri !== pending.redirectUri ||
      value.resource !== pending.resource ||
      value.stateDigest !== pending.stateDigest.toString("base64url") ||
      value.codeChallenge !== pending.pkceChallenge ||
      !constantTimeSecretEqual(digest.toString("base64url"), value.transactionDigest) ||
      !constantTimeSecretEqual(
        pending.continuationBinding.toString("base64url"),
        value.continuationBinding
      ) ||
      !constantTimeSecretEqual(
        digestSecret(value.state).toString("base64url"),
        pending.stateDigest.toString("base64url")
      )
    ) {
      return null;
    }
    const client = await resolveActiveOAuthClient(pending.clientId);
    if (!client || !redirectUriApproved(client.redirectUris, pending.redirectUri)) return null;
    return { ...pending, state: value.state };
  } catch {
    return null;
  }
}

/**
 * The consent page of the app request that a window names with its form nonce, or null when that
 * request is gone, replaced or expired. A different tab may replace the browser's app request, so
 * a window finds only its own request here and a request it did not start never redirects it.
 */
export async function oauthConsentPathForNonce(
  request: Request,
  formNonce: string
): Promise<string | null> {
  const live = await liveOAuthContinuationForNonce(request, formNonce);
  return live ? oauthConsentPath(live.transaction) : null;
}

/**
 * The live app request that a window names with its form nonce, or null when it is gone, replaced
 * or expired. Both the consent path and the invitation admission read it from here.
 */
export async function liveOAuthContinuationForNonce(
  request: Request,
  formNonce: string
): Promise<{
  transaction: string;
  transactionDigest: Buffer;
  continuation: OAuthContinuation;
} | null> {
  const transaction = oauthContinuationToken(request);
  const transactionDigest = oauthContinuationDigest(request);
  const continuation = transaction ? await resolveOAuthContinuation(request) : null;
  return transaction &&
    transactionDigest &&
    continuation &&
    validateOAuthContinuationNonce({ continuation, transaction, formNonce })
    ? { transaction, transactionDigest, continuation }
    : null;
}

export function validateOAuthContinuationNonce(input: {
  continuation: OAuthContinuation;
  transaction: string;
  formNonce: string;
}): boolean {
  const nonceDigest = tokenDigest(input.formNonce);
  if (!nonceDigest) return false;
  const binding = continuationBinding({
    transaction: input.transaction,
    formNonce: input.formNonce,
    clientId: input.continuation.clientId,
    redirectUri: input.continuation.redirectUri,
    resource: input.continuation.resource,
    stateDigest: input.continuation.stateDigest,
    codeChallenge: input.continuation.pkceChallenge,
    scopes: input.continuation.scopes,
  });
  return (
    constantTimeSecretEqual(
      nonceDigest.toString("base64url"),
      input.continuation.formNonceDigest.toString("base64url")
    ) &&
    constantTimeSecretEqual(
      binding.toString("base64url"),
      input.continuation.continuationBinding.toString("base64url")
    )
  );
}

export function mintContinuationCode(continuation: OAuthContinuation): {
  code: string;
  codeDigest: Buffer;
  codeExpiresAt: Date;
} {
  const material = mintAuthorizationCode({
    clientId: continuation.clientId,
    redirectUri: continuation.redirectUri,
    resource: continuation.resource,
    scopes: continuation.scopes.filter(
      (scope): scope is StoredScope => scope === STORED_READ || scope === STORED_WRITE
    ),
    offlineAccess: continuation.scopes.includes("offline_access"),
    codeChallenge: "",
  } satisfies Omit<AuthorizationCodeRecord, "expiresAt" | "offlineAccess"> & {
    offlineAccess: boolean;
  });
  return {
    code: material.code,
    codeDigest: material.codeDigest,
    codeExpiresAt: material.record.expiresAt,
  };
}

export function authorizationRedirect(continuation: OAuthContinuation, code: string): string {
  const redirect = new URL(continuation.redirectUri);
  redirect.searchParams.set("code", code);
  redirect.searchParams.set("state", continuation.state);
  return redirect.toString();
}

/** RFC 6749 section 4.1.2.1: the owner refused, so the client learns `access_denied` and no code. */
export function authorizationDenialRedirect(continuation: OAuthContinuation): string {
  const redirect = new URL(continuation.redirectUri);
  redirect.searchParams.set("error", "access_denied");
  redirect.searchParams.set("state", continuation.state);
  return redirect.toString();
}
