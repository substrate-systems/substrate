import { createHash } from "node:crypto";
import { parseExomemPublicBaseUrl } from "./public-origin";
import {
  digestSecret,
  generateExternalToken,
  type RandomBytesSource,
  SensitiveSecret,
  tokenDigest,
} from "./security";
import { redirectUriApproved } from "./oauth-client-admission";
import { OAUTH_PATH, type OAuthPath } from "../exomem/oauth-paths";
import {
  ADVERTISED_SCOPES,
  STORED_READ,
  STORED_WRITE,
  storedScope,
  type StoredScope,
} from "../exomem/oauth-scopes";

export { LEGACY_OAUTH_PATH, OAUTH_PATH, type OAuthPath } from "../exomem/oauth-paths";

const AUTHORIZATION_CODE_TTL_MS = 5 * 60 * 1000;
// One hour: parallel CLI sessions refresh on their own cadence, and revocation
// still lands at once because every call checks the family and grant.
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const ACCESS_TOKEN_TTL_MS = ACCESS_TOKEN_TTL_SECONDS * 1000;
// RFC 7636 section 4.1: code-verifier = 43*128unreserved, and unreserved is
// ALPHA / DIGIT / "-" / "." / "_" / "~". The S256 challenge is a different
// grammar: base64url(SHA-256) without padding, always exactly 43 characters.
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
// One list, three places. The authorization-server document, the
// protected-resource document and the bearer challenge each tell a client what
// it may ask for, and they drifted: the resource document listed only the two
// read and write scopes while the authorization server listed `offline_access` too.
// `refresh_allowed` is derived from the scope the client actually requests, so
// that omission decided, silently, which clients got a refresh token.
export { ADVERTISED_SCOPES } from "../exomem/oauth-scopes";

export type OAuthClient = {
  clientId: string;
  redirectUris: readonly string[];
};

export type CimdMetadata = {
  client_id: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none";
};

export type AuthorizationRequest = {
  client: OAuthClient;
  resource: string;
  requestedResource: string | null | undefined;
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
};

const AUTHORIZE_PARAMETER_NAMES = new Set([
  "response_type",
  "client_id",
  "redirect_uri",
  "resource",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
]);

/**
 * Bounds the work an unauthenticated caller can ask of us now that unrecognized
 * parameters are dropped rather than rejected. Far above any real client: the
 * widest request we have seen carries nine.
 */
const MAX_AUTHORIZE_PARAMETERS = 64;

/**
 * RFC 6749 section 3.1 requires the authorization endpoint to ignore parameters
 * it does not understand, and real clients rely on it. ChatGPT appends the
 * OpenID Connect `ui_locales` hint to every connector authorization; rejecting
 * the request outright made every ChatGPT connector fail at parameter parsing,
 * before client resolution could even run.
 *
 * Ignoring is not loosening: a dropped parameter cannot reach any decision.
 * Every recognized parameter is still validated exactly as before, and a
 * repeated recognized parameter is still fatal, because that is the ambiguity
 * an attacker would use to smuggle a second value past validation.
 */
export function parseAuthorizeParameters(params: URLSearchParams): Record<string, string> {
  const result: Record<string, string> = {};
  let seen = 0;
  for (const [name] of params) {
    if (++seen > MAX_AUTHORIZE_PARAMETERS) return invalidRequest();
    if (!AUTHORIZE_PARAMETER_NAMES.has(name)) continue;
    if (params.getAll(name).length !== 1) return invalidRequest();
    result[name] = params.get(name) ?? "";
  }
  return result;
}

export type ValidAuthorizationRequest = {
  clientId: string;
  redirectUri: string;
  resource: string;
  scopes: StoredScope[];
  offlineAccess: boolean;
  state: string;
  codeChallenge: string;
};

/**
 * The check that refused an authorization request. A client sees only OAUTH_INVALID_REQUEST;
 * the reason is for the operator's content-free event, so a refused connector can be told apart.
 */
export type AuthorizationRefusalReason =
  | "resource"
  | "redirect"
  | "state"
  | "pkce_method"
  | "challenge"
  | "scope";

export class OAuthProtocolError extends Error {
  readonly code: "OAUTH_INVALID_REQUEST" | "OAUTH_INVALID_GRANT";
  readonly reason: AuthorizationRefusalReason | null;

  constructor(code: OAuthProtocolError["code"], reason: AuthorizationRefusalReason | null = null) {
    super(code);
    this.name = "OAuthProtocolError";
    this.code = code;
    this.reason = reason;
  }
}

export function issuerUrl(baseUrl: string, path: OAuthPath = OAUTH_PATH): string {
  return `${parseExomemPublicBaseUrl(baseUrl)}${path}`;
}

/**
 * RFC 8414 metadata. `registration_endpoint` appears only while the generic
 * client lane admits clients, so a disabled lane is not discoverable.
 */
export function buildAuthorizationServerMetadata(
  baseUrl: string,
  options: { registrationEnabled?: boolean; path?: OAuthPath } = {}
): Record<string, unknown> {
  const issuer = issuerUrl(baseUrl, options.path);
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    revocation_endpoint: `${issuer}/revoke`,
    ...(options.registrationEnabled ? { registration_endpoint: `${issuer}/register` } : {}),
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...ADVERTISED_SCOPES],
  };
}

/** Returns a raw credential only when it appears as the sole bearer header value. */
export function parseBearerAuthorization(value: string | null): string | null {
  if (!value) return null;
  const match = /^Bearer ([A-Za-z0-9_-]{43,})$/i.exec(value);
  return match ? match[1] : null;
}

export function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

export function isPkceVerifier(value: string): boolean {
  return PKCE_VERIFIER.test(value);
}

function invalidRequest(reason: AuthorizationRefusalReason | null = null): never {
  throw new OAuthProtocolError("OAUTH_INVALID_REQUEST", reason);
}

export function validateAuthorizationRequest(
  input: AuthorizationRequest
): ValidAuthorizationRequest {
  // RFC 8707 section 2 lets a client omit `resource`; the grant then binds to the resource
  // the caller resolved. Some MCP clients omit it. A named resource must match.
  if (input.requestedResource != null && input.requestedResource !== input.resource)
    return invalidRequest("resource");
  if (!redirectUriApproved(input.client.redirectUris, input.redirectUri))
    return invalidRequest("redirect");
  if (!input.state || input.state.length > 2048) return invalidRequest("state");
  if (input.codeChallengeMethod !== "S256") return invalidRequest("pkce_method");
  if (!PKCE_S256_CHALLENGE.test(input.codeChallenge)) return invalidRequest("challenge");
  // Either spelling of a scope maps to its stored form; an unknown scope refuses the request.
  const requested = input.scope.split(" ").filter(Boolean).map(storedScope);
  if (requested.some((scope) => scope === null)) return invalidRequest("scope");
  const scopes = [...new Set(requested)];
  if (!scopes.some((scope) => scope === STORED_READ || scope === STORED_WRITE)) {
    return invalidRequest("scope");
  }
  return {
    clientId: input.client.clientId,
    redirectUri: input.redirectUri,
    resource: input.resource,
    scopes: scopes.filter(
      (scope): scope is StoredScope => scope === STORED_READ || scope === STORED_WRITE
    ),
    offlineAccess: scopes.includes("offline_access"),
    state: input.state,
    codeChallenge: input.codeChallenge,
  };
}

/**
 * CIMD is compatibility-only for explicitly promoted hosts. Fetching, DNS
 * resolution, redirect following, and caching stay at the storage boundary;
 * this parser deliberately accepts only the already bounded response.
 */
export function validateCimdMetadata(
  input: { clientId: string; allowedHosts: readonly string[]; metadata: CimdMetadata },
  approvedRedirectUris: readonly string[]
): OAuthClient {
  let clientUrl: URL;
  try {
    clientUrl = new URL(input.clientId);
  } catch {
    return invalidRequest();
  }
  if (
    clientUrl.protocol !== "https:" ||
    clientUrl.username ||
    clientUrl.password ||
    clientUrl.search ||
    clientUrl.hash ||
    !input.allowedHosts.includes(clientUrl.hostname.toLowerCase()) ||
    input.metadata.client_id !== input.clientId ||
    input.metadata.token_endpoint_auth_method !== "none" ||
    !Array.isArray(input.metadata.redirect_uris) ||
    input.metadata.redirect_uris.length === 0 ||
    input.metadata.redirect_uris.some((redirectUri) => !approvedRedirectUris.includes(redirectUri))
  ) {
    return invalidRequest();
  }
  return { clientId: input.clientId, redirectUris: input.metadata.redirect_uris };
}

export type AuthorizationCodeRecord = {
  clientId: string;
  redirectUri: string;
  resource: string;
  scopes: StoredScope[];
  offlineAccess: boolean;
  codeChallenge: string;
  expiresAt: Date;
};

export function mintAuthorizationCode(
  input: Omit<AuthorizationCodeRecord, "expiresAt" | "offlineAccess"> & {
    offlineAccess?: boolean;
    now?: Date;
    randomBytes?: RandomBytesSource;
  }
): { code: string; codeDigest: Buffer; record: AuthorizationCodeRecord } {
  const code = generateExternalToken(input.randomBytes);
  return {
    code,
    codeDigest: digestSecret(code),
    record: {
      clientId: input.clientId,
      redirectUri: input.redirectUri,
      resource: input.resource,
      scopes: input.scopes,
      offlineAccess: input.offlineAccess ?? false,
      codeChallenge: input.codeChallenge,
      expiresAt: new Date((input.now ?? new Date()).getTime() + AUTHORIZATION_CODE_TTL_MS),
    },
  };
}

export type OpaqueTokenMaterial = {
  accessToken: SensitiveSecret;
  accessTokenDigest: Buffer;
  accessTokenExpiresAt: Date;
  refreshToken?: SensitiveSecret;
  refreshTokenDigest?: Buffer;
};

export function mintOpaqueTokenMaterial(input: {
  now?: Date;
  randomBytes?: RandomBytesSource;
  refreshAllowed?: boolean;
}): OpaqueTokenMaterial {
  const accessToken = generateExternalToken(input.randomBytes);
  const refreshToken =
    input.refreshAllowed === false ? undefined : generateExternalToken(input.randomBytes);
  return {
    accessToken: new SensitiveSecret(accessToken),
    accessTokenDigest: digestSecret(accessToken),
    accessTokenExpiresAt: new Date((input.now ?? new Date()).getTime() + ACCESS_TOKEN_TTL_MS),
    ...(refreshToken
      ? {
          refreshToken: new SensitiveSecret(refreshToken),
          refreshTokenDigest: digestSecret(refreshToken),
        }
      : {}),
  };
}

export async function exchangeAuthorizationCode(
  input: {
    code: string;
    clientId: string;
    redirectUri: string;
    resource: string;
    codeVerifier: string;
  },
  dependencies: {
    consumeAuthorizationCode: (input: {
      codeDigest: Buffer;
      clientId: string;
      redirectUri: string;
      resource: string;
      pkceChallenge: string;
    }) => Promise<AuthorizationCodeRecord | null>;
    now?: () => Date;
    randomBytes?: RandomBytesSource;
  }
): Promise<
  OpaqueTokenMaterial & Pick<AuthorizationCodeRecord, "clientId" | "resource" | "scopes">
> {
  const codeDigest = tokenDigest(input.code);
  if (!codeDigest || !isPkceVerifier(input.codeVerifier)) {
    throw new OAuthProtocolError("OAUTH_INVALID_GRANT");
  }
  const record = await dependencies.consumeAuthorizationCode({
    codeDigest,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    resource: input.resource,
    pkceChallenge: pkceS256(input.codeVerifier),
  });
  const now = dependencies.now?.() ?? new Date();
  if (
    !record ||
    record.expiresAt <= now ||
    record.clientId !== input.clientId ||
    record.redirectUri !== input.redirectUri ||
    record.resource !== input.resource ||
    record.codeChallenge !== pkceS256(input.codeVerifier)
  ) {
    throw new OAuthProtocolError("OAUTH_INVALID_GRANT");
  }
  return {
    ...mintOpaqueTokenMaterial({
      now,
      randomBytes: dependencies.randomBytes,
      refreshAllowed: record.offlineAccess,
    }),
    clientId: record.clientId,
    resource: record.resource,
    scopes: record.scopes,
  };
}

export async function rotateRefreshToken(
  input: { refreshToken: string; clientId: string; resource: string },
  dependencies: {
    rotate: (input: {
      refreshDigest: Buffer;
      replacementRefreshDigest: Buffer;
      accessDigest: Buffer;
      accessExpiresAt: Date;
      clientId: string;
      resource: string;
    }) => Promise<{
      clientId: string;
      resource: string;
      scopes: StoredScope[];
    } | null>;
    now?: () => Date;
    randomBytes?: RandomBytesSource;
  }
): Promise<
  OpaqueTokenMaterial & {
    clientId: string;
    resource: string;
    scopes: StoredScope[];
  }
> {
  const refreshDigest = tokenDigest(input.refreshToken);
  if (!refreshDigest) throw new OAuthProtocolError("OAUTH_INVALID_GRANT");
  const now = dependencies.now?.() ?? new Date();
  const material = mintOpaqueTokenMaterial({
    now,
    randomBytes: dependencies.randomBytes,
    refreshAllowed: true,
  });
  const record = await dependencies.rotate({
    refreshDigest,
    replacementRefreshDigest: material.refreshTokenDigest!,
    accessDigest: material.accessTokenDigest,
    accessExpiresAt: material.accessTokenExpiresAt,
    clientId: input.clientId,
    resource: input.resource,
  });
  if (!record || record.clientId !== input.clientId || record.resource !== input.resource) {
    throw new OAuthProtocolError("OAUTH_INVALID_GRANT");
  }
  return { ...material, ...record };
}
