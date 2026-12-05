import { createHmac } from "node:crypto";
import { rateLimitHasRoom, takeRateLimit as takeRateLimitQuery } from "./db";
import { controlPlaneKeyFromEnv } from "./security";

export type ExomemRateLimitRule = {
  scope: string;
  limit: number;
  windowSeconds: number;
};

export const EXOMEM_RATE_LIMITS = {
  adminPreAuthReadIp: {
    scope: "exomem:admin-pre-auth-read-ip",
    limit: 300,
    windowSeconds: 60,
  },
  adminPreAuthMutationIp: {
    scope: "exomem:admin-pre-auth-mutation-ip",
    limit: 120,
    windowSeconds: 10 * 60,
  },
  adminAuthenticatedRead: {
    scope: "exomem:admin-authenticated-read",
    limit: 600,
    windowSeconds: 60,
  },
  adminAuthenticatedMutation: {
    scope: "exomem:admin-authenticated-mutation",
    limit: 60,
    windowSeconds: 60,
  },
  // "Start with your email" (sign-in links, start links and waitlist places
  // alike). Both are taken before the request learns anything about the
  // address, so a limited request looks the same whoever it names.
  startEmail: {
    scope: "exomem:start:email",
    limit: 5,
    windowSeconds: 60 * 60,
  },
  startIp: {
    scope: "exomem:start:ip",
    limit: 20,
    windowSeconds: 60 * 60,
  },
  // This common browser cooldown prevents repeated links from superseding each other; it never depends on the address.
  startBrowser: {
    scope: "exomem:start:browser",
    limit: 1,
    windowSeconds: 60,
  },
  // Start links that `open` mode hands out, to newcomers and promoted waiting
  // people together, under one key for everybody. `limit` is the default;
  // `EXOMEM_SELF_SERVE_ADMISSIONS_PER_HOUR` sizes it (self-serve-admission.ts).
  selfServeAdmission: {
    scope: "exomem:self-serve-admission",
    limit: 5,
    windowSeconds: 60 * 60,
  },
  // Invitation inspect is public and calls Paddle's price preview, so each
  // network address is bounded before the token is looked up.
  inviteInspectIp: {
    scope: "exomem:invite-inspect:ip",
    limit: 60,
    windowSeconds: 10 * 60,
  },
  // Invitation redemption, in the browser or through an OAuth continuation,
  // is public and may wait on the Cloud capacity lock, so each network
  // address is bounded before the token is looked up. A person redeems once.
  inviteRedeemIp: {
    scope: "exomem:invite-redeem:ip",
    limit: 20,
    windowSeconds: 10 * 60,
  },
  // Owner actions that wait on Paddle or the cell controller: checkout, an
  // invitation decision and an export link. One bucket per account covers all
  // three; a person presses each a few times, never thirty in ten minutes.
  ownerProviderCallTenant: {
    scope: "exomem:owner-provider-call:tenant",
    limit: 30,
    windowSeconds: 10 * 60,
  },
  // A download link from Home mints one ticket. A video element can ask again after
  // a seek, but a person plays a few recordings a minute, never 120.
  ownerMediaTicketTenant: {
    scope: "exomem:owner-media-ticket:tenant",
    limit: 120,
    windowSeconds: 60,
  },
  // Lookup reservations already permit one request per import at a time.
  ownerImportRecipient: {
    scope: "exomem:owner-import-recipient:tenant",
    limit: 20,
    windowSeconds: 60,
  },
  oauthAuthorizeIp: {
    scope: "exomem:oauth-authorize:ip",
    limit: 60,
    windowSeconds: 10 * 60,
  },
  oauthAuthorizeClient: {
    scope: "exomem:oauth-authorize:client",
    limit: 120,
    windowSeconds: 10 * 60,
  },
  // First-authorization CIMD registration is an unauthenticated write that also
  // drives an outbound fetch, so it is bounded far tighter than authorization
  // itself. A real user registers once per connector, not repeatedly.
  oauthClientAutoRegisterIp: {
    scope: "exomem:oauth-client-auto-register:ip",
    limit: 5,
    windowSeconds: 10 * 60,
  },
  // Generic client registration (RFC 7591) is the same class of unauthenticated
  // write as CIMD auto-registration, without the outbound fetch, and a real
  // client registers once per install. Its population bound is the backstop.
  oauthClientRegisterIp: {
    scope: "exomem:oauth-client-register:ip",
    limit: 5,
    windowSeconds: 10 * 60,
  },
  oauthTokenIp: {
    scope: "exomem:oauth-token:ip",
    limit: 30,
    windowSeconds: 60,
  },
  // Failed fetches of a connector's lapsed metadata document at refresh. Past
  // the limit, a refresh is refused without a fetch, so a document that keeps
  // failing is not fetched on every refresh. A success counts nothing: one
  // claude.ai client ID serves every Claude user, and the refreshes that arrive
  // while one fetch runs each fetch too.
  oauthConnectorMetadataRefetchFailureClient: {
    scope: "exomem:oauth-connector-metadata-refetch-failure:client",
    limit: 10,
    windowSeconds: 10 * 60,
  },
  oauthRevokeIp: {
    scope: "exomem:oauth-revoke:ip",
    limit: 30,
    windowSeconds: 60,
  },
  mcpIp: {
    scope: "exomem:mcp:ip",
    limit: 120,
    windowSeconds: 60,
  },
  mcpIdentity: {
    scope: "exomem:mcp:identity",
    limit: 300,
    windowSeconds: 60,
  },
  // Wrong sign-in codes, counted per account across every emailed link. A failure takes one unit
  // (read before the try, taken after a miss), so a right code never fills it. The link itself
  // is never limited by it. Twenty a day leaves a person room for typos and a guesser about
  // twenty tries in a million per day.
  signInCodeFailureAccount: {
    scope: "exomem:sign-in-code-failure:account",
    limit: 20,
    windowSeconds: 24 * 60 * 60,
  },
  deletionConfirmation: {
    scope: "exomem:deletion-confirmation",
    limit: 3,
    windowSeconds: 60 * 60,
  },
  marketplaceReviewerIp: {
    scope: "exomem:marketplace-reviewer:ip",
    limit: 20,
    windowSeconds: 10 * 60,
  },
  marketplaceReviewerUsername: {
    scope: "exomem:marketplace-reviewer:username",
    limit: 10,
    windowSeconds: 10 * 60,
  },
} as const satisfies Record<string, ExomemRateLimitRule>;

const MAX_RATE_LIMIT_WINDOW_SECONDS = Math.max(
  ...Object.values(EXOMEM_RATE_LIMITS).map((rule) => rule.windowSeconds)
);
export const EXOMEM_RATE_LIMIT_RETENTION_MARGIN_SECONDS = 60 * 60;
export const EXOMEM_RATE_LIMIT_RETENTION_SECONDS =
  MAX_RATE_LIMIT_WINDOW_SECONDS + EXOMEM_RATE_LIMIT_RETENTION_MARGIN_SECONDS;

export function hashRateLimitKey(
  rule: ExomemRateLimitRule,
  value: string,
  key: Buffer = controlPlaneKeyFromEnv()
): string {
  return createHmac("sha256", key)
    .update("exomem-rate-limit:v1\0", "utf8")
    .update(rule.scope, "utf8")
    .update("\0", "utf8")
    .update(value, "utf8")
    .digest("hex");
}

export async function takeExomemRateLimit(
  rule: ExomemRateLimitRule,
  value: string,
  dependencies: {
    key?: Buffer;
    take?: typeof takeRateLimitQuery;
  } = {}
): Promise<boolean> {
  return (dependencies.take ?? takeRateLimitQuery)({
    scope: rule.scope,
    keyDigest: hashRateLimitKey(rule, value, dependencies.key),
    limit: rule.limit,
    windowSeconds: rule.windowSeconds,
  });
}

// For a limit that counts only failures: read this before the attempt, and
// take the rule only when the attempt fails.
export async function exomemRateLimitHasRoom(
  rule: ExomemRateLimitRule,
  value: string
): Promise<boolean> {
  return rateLimitHasRoom({
    scope: rule.scope,
    keyDigest: hashRateLimitKey(rule, value),
    limit: rule.limit,
    windowSeconds: rule.windowSeconds,
  });
}

export function clientAddressKey(request: Request): string | null {
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first || null;
}

export function normalizedEmailRateLimitKey(value: string): string {
  return value.trim().toLowerCase();
}
