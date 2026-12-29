/**
 * Shared types for the Hosted Backup module.
 * Shapes locked in `hosted-backup-contract.md` (repo root).
 */

// Keep the emitted schema at 2.0 until released 2.0 engines are retired:
// they reject a newer response header after a write has already mutated state.
// The two-phase protocol is additive and is selected by an incoming 2.1
// request header; a later release can advertise 2.1 once that fleet is gone.
export const SchemaVersion = "2.0" as const;
export type SchemaVersion = typeof SchemaVersion;

export type SubscriptionStatus = "none" | "active" | "grace" | "paused" | "cancelled";

export type KdfParams = {
  algorithm: "argon2id";
  memory: number;
  iterations: number;
  parallelism: number;
};

export const KDF_FLOOR: Readonly<KdfParams> = Object.freeze({
  algorithm: "argon2id",
  memory: 65536,
  iterations: 3,
  parallelism: 4,
});

export type JwtClaims = {
  iss: string;
  sub: string;
  aud: string;
  iat: number;
  exp: number;
  nbf: number;
  jti: string;
  subscription_status: SubscriptionStatus;
  /** The person's `auth_credentials.recovery_generation` at issue; absent counts as 0. */
  recovery_generation?: number;
};

// --- Auth request/response shapes ---

export type SignupRequest = {
  email: string;
  serverPassword: string; // base64
  salt: string; // base64
  kdfParams: KdfParams;
  wrappedDEK: string; // base64
  recoveryKeyVerifier: string; // base64 (the proof bytes; server hashes them)
  recoveryKeyWrappedDEK: string; // base64
};

export type SignupResponse = {
  userId: string;
  accessToken: string;
  refreshToken: string;
};

export type LoginStep1Request = { email: string };
export type LoginStep1Response = { salt: string; kdfParams: KdfParams };

export type LoginStep2Request = { email: string; serverPassword: string };
export type LoginStep2Response = {
  userId: string;
  accessToken: string;
  refreshToken: string;
  wrappedDEK: string;
};

export type RefreshRequest = { refreshToken: string };
export type RefreshResponse = { accessToken: string; refreshToken: string };

export type LogoutRequest = { refreshToken: string };
export type LogoutResponse = { ok: true };

export type RecoverRequest = { email: string; recoveryKeyProof: string };
export type RecoverResponse = {
  recoveryToken: string;
  recoveryKeyWrappedDEK: string;
  ttlSeconds: number;
};

// Contract §6: recoveryToken is carried as Authorization: Bearer, not in body.
export type RecoverFinalizeRequest = {
  newServerPassword: string;
  newSalt: string;
  newKdfParams: KdfParams;
  newWrappedDEK: string;
};
export type RecoverFinalizeResponse = {
  userId: string;
  accessToken: string;
  refreshToken: string;
  subscriptionStatus: SubscriptionStatus;
};

// --- Account ---

export type AccountMeResponse = {
  userId: string;
  email: string;
  createdAt: string;
  subscriptionStatus: SubscriptionStatus;
  plan: string | null;
  currentPeriodEnd: string | null;
  scheduledCancelAt: string | null;
  gracePeriodEndsAt: string | null;
  /** Authoritative final Cloud-data retention deadline, if one is running. */
  retentionEndsAt: string | null;
  paddleSubscriptionId: string | null;
  paddleCustomerId: string | null;
  // Backup freshness + quota surface (issue #59). lastBackupAt is the most
  // recent active version's createdAt (null if none); quota is current usage
  // vs the plan limit; versionCount is the active version count.
  lastBackupAt: string | null;
  quotaUsedBytes: number;
  quotaTotalBytes: number;
  versionCount: number;
};

export type CheckoutResponse = {
  checkoutUrl: string;
  transactionId: string;
};

export type AccountDeleteResponse = { ok: true };

// /api/auth/browser-session — Account Portal handoff token.
// Engine mints via this endpoint; GUI opens `accountUrl?session=<token>`.
// Substrate redeems on landing, sets HttpOnly cookie, redirects to clean URL.
export type BrowserSessionResponse = {
  sessionToken: string;
  accountUrl: string;
};

// /api/billing/portal — Paddle customer-portal session URL.
// Cookie-authenticated (via the account session cookie set by redeem).
export type BillingPortalResponse = {
  portalUrl: string;
};

// --- Backups (storage) ---

export type BackupSummary = {
  id: string;
  name: string;
  latestVersionId: string | null;
  versionCount: number;
  totalSize: number;
  updatedAt: string;
};

export type ListBackupsResponse = { backups: BackupSummary[] };

export type CreateBackupRequest = { name: string };
export type CreateBackupResponse = { backupId: string };

export type VersionSummary = {
  versionId: string;
  createdAt: string;
  size: number;
  manifestSha256: string; // hex
};
export type ListVersionsResponse = { versions: VersionSummary[] };

export type ChunkMetadata = {
  index: number;
  encryptedSize: number;
  sha256: string; // hex
};

export type CreateVersionRequest = {
  encryptedManifest: string; // base64
  chunkMetadata: ChunkMetadata[];
  /**
   * Stable across a client retry of the same push. New engines send the same
   * value in X-Endstate-Operation-ID; this body field remains compatible with
   * earlier callers and must match the header if both are supplied.
   */
  operationId?: string;
};

export type UploadUrl = {
  chunkIndex: number;
  presignedUrl: string;
  expiresAt: string; // ISO-8601
};

export type CreateVersionResponse = {
  versionId: string;
  uploadUrls: UploadUrl[];
  /** Present only when an operation-ID replay finds an already published version. */
  alreadyCommitted?: boolean;
  /**
   * Every new version remains invisible (not listed, restorable, or counted
   * as committed usage) until it is verified and published. Schema-2.1+
   * clients publish explicitly; the bounded reconciliation pass handles
   * compatibility clients.
   */
  requiresCommit?: boolean;
};

// POST /api/backups/:backupId/versions/:versionId/commit — contract §7.
// Idempotent: a repeat call returns the original commit timestamp with
// `alreadyCommitted: true` and re-prunes nothing.
export type CommitVersionResponse = {
  versionId: string;
  committedAt: string; // ISO-8601
  alreadyCommitted: boolean;
};

export type DownloadUrlsRequest = { chunkIndices: number[] };
export type DownloadUrlsResponse = { urls: UploadUrl[] };

// --- Storage constants ---

export const DEFAULT_QUOTA_BYTES = 1024 * 1024 * 1024; // 1 GiB, contract §8
export const VERSION_RETENTION = 5; // contract §8
export const PRESIGNED_URL_TTL_S = 300; // contract §8

// --- OIDC discovery (contract §9) ---

export type EndstateExtensions = {
  auth_signup_endpoint: string;
  auth_login_endpoint: string;
  auth_refresh_endpoint: string;
  auth_logout_endpoint: string;
  auth_recover_endpoint: string;
  backup_api_base: string;
  supported_kdf_algorithms: ["argon2id"];
  supported_envelope_versions: number[];
  min_kdf_params: { memory: number; iterations: number; parallelism: number };
  /** Optional, rollout-gated features that newer engines may opt into. */
  backup_api_capabilities?: ["version-create-operation-replay-v1"];
};

export type OidcDiscoveryDocument = {
  issuer: string;
  jwks_uri: string;
  id_token_signing_alg_values_supported: ["EdDSA"];
  endstate_extensions: EndstateExtensions;
};

export type Jwk = {
  kty: "OKP";
  crv: "Ed25519";
  alg: "EdDSA";
  use: "sig";
  kid: string;
  x: string; // base64url
};
export type Jwks = { keys: Jwk[] };

// --- Error envelope (contract §7) ---

export type ErrorEnvelope = {
  success: false;
  error: {
    code: string;
    message: string;
    detail?: Record<string, unknown>;
    remediation?: string;
    docsKey?: string;
  };
};
