import { createHmac } from "node:crypto";
import { rateLimitHasRoom, rateLimitResetSeconds, takeRateLimit as takeRateLimitQuery } from "./db";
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
  // Authorize runs in a person's own browser, so one network address (IPv6 by its /64) carries a
  // household or an office, not an assistant: 60 in 10 minutes is far above a person's pace.
  // No ceiling per client ID: the ID is public, so such a ceiling would let anyone lock every user
  // of an assistant out.
  oauthAuthorizeIp: {
    scope: "exomem:oauth-authorize:ip",
    limit: 60,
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
  // write as CIMD auto-registration, without the outbound fetch. A client registers once per
  // install, but an assistant whose callback is server-side may register from its own servers for
  // each user, so one network address may be shared by all of them. 500 per 10 minutes is 3,000 an
  // hour and 72,000 a day per network address, seven times the load target (10,000 tenants)
  // arriving in one day. The sweep retires 60,000 unused clients an hour, so above about 20 sustained
  // network addresses the backlog grows by (3,000 x N - 60,000) an hour: 30 addresses fill the
  // generic bound (migration 0107, 500,000) in about 17 hours and 50 in about 6. An IPv6 /48 holds
  // 65,536 /64 keys, so this limit alone does not stop a determined flood; the partition bound does.
  oauthClientRegisterIp: {
    scope: "exomem:oauth-client-register:ip",
    limit: 500,
    windowSeconds: 10 * 60,
  },
  // Token calls that the server refused (invalid_grant, invalid_client, invalid_request), counted
  // per network address. The credential is checked first and a refusal takes one count; once the
  // count is spent the refusal answers 429. A call that succeeds takes no row and is never refused
  // by the count, so an assistant's servers, which exchange for all its users from a few
  // network addresses, never share one count. Load target (10,000 tenants): a tenth active refreshes once
  // an hour, 1,000 successes an hour, none counted. If one in a hundred of those is refused, that
  // is 10 an hour. The bearer's 256-bit space, not this count, bounds a guesser.
  oauthTokenFailureIp: {
    scope: "exomem:oauth-token-failure:ip",
    limit: 120,
    windowSeconds: 60,
  },
  // A coarse ceiling on every token call per network address, taken before the form is read, so
  // one network address cannot make the endpoint open unbounded transactions. Traffic that shares
  // an assistant's network address could spend it, but at this value that is a remote lever.
  // Load target (10,000 tenants):
  // all refreshing hourly is 167 a minute; 6,000 absorbs a backlog of about 36 minutes after an
  // outage arriving at once.
  oauthTokenIp: {
    scope: "exomem:oauth-token:ip",
    limit: 6_000,
    windowSeconds: 60,
  },
  // One live refresh token presented again and again: a client stuck in a retry loop, or a replay,
  // each presentation writing a token row. It is keyed on the grant that a real credential names,
  // taken only after the credential lookup found one, so a made-up credential costs no row here.
  // A person refreshes once an hour, and a lost reply or concurrent refresh adds a few more, so
  // 10 in 10 minutes never meets the load target (10,000 tenants, one refresh each per hour).
  oauthTokenGrant: {
    scope: "exomem:oauth-token:grant",
    limit: 10,
    windowSeconds: 10 * 60,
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
  // A failure meter per network address: only a request whose bearer did not resolve pays it, so
  // an assistant's servers, which call for all its users from a few network addresses, never share one
  // count. A resolved call takes only its mcpIdentity limit. Load target (10,000 tenants): a tenth
  // of them active through one network address at ten calls a minute is 10,000 resolved calls a minute,
  // and none pay here. An expired bearer (one hour) costs its user one failure an hour, so those
  // 1,000 active tenants cost 17 a minute; 120 a minute is seven times that and holds a guesser
  // to two bearers a second.
  mcpFailureIp: {
    scope: "exomem:mcp-failure:ip",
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
  // Wrong codes from a new person's start or invitation email, counted per email address across
  // every emailed link, because that person has no account yet to count them on. Read before the
  // try and taken after a miss, as for the account above, so a right code never fills it. Twenty a
  // day leaves room for typos and a guesser about twenty tries in a million per day. At 10,000
  // tenants arriving once each, a row exists only for an email address that missed, so at most
  // 10,000 rows a day, each purged with the other buckets after the longest window.
  signInCodeFailureEmail: {
    scope: "exomem:sign-in-code-failure:email",
    limit: 20,
    windowSeconds: 24 * 60 * 60,
  },
  // Wrong codes from one network address, for an owner's and a new person's code alike, so a
  // guesser cannot spread tries over many email addresses (twenty each) from one place. Read
  // before the try and taken after a miss, so a right code takes nothing and a shared egress that
  // signs people in draws no row. Fifty an hour lets about ten people behind one office network address
  // each miss five times; a guesser behind one network address gets 1,200 tries a day, 0.12 % of one
  // link's million codes, spread over every link it can reach. A row exists only for a network
  // network address that missed, so 10,000 tenants arriving once each cost at most 10,000 rows.
  signInCodeFailureNetwork: {
    scope: "exomem:sign-in-code-failure:network",
    limit: 50,
    windowSeconds: 60 * 60,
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

// Seconds until the rule's window ends for this value: the Retry-After of a request it refused.
export async function exomemRateLimitResetSeconds(
  rule: ExomemRateLimitRule,
  value: string
): Promise<number> {
  return rateLimitResetSeconds({
    scope: rule.scope,
    keyDigest: hashRateLimitKey(rule, value),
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
