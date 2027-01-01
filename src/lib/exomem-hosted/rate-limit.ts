import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import {
  giveBackRateLimit,
  rateLimitHasRoom,
  rateLimitResetSeconds,
  takeRateLimit as takeRateLimitQuery,
} from "./db";
import { controlPlaneKeyFromEnv } from "./security";

export type ExomemRateLimitRule = {
  scope: string;
  limit: number;
  windowSeconds: number;
};

// A locked authenticator app's code pair counts no app miss, so this budget is what bounds guessing
// it, wherever a pair is the proof.
const APP_PAIR_TRIES = { limit: 30, windowSeconds: 60 * 60 };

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
  // "Start with your email" (sign-in codes, start codes and waitlist places
  // alike). Both are taken before the request learns anything about the
  // address, so a limited request looks the same whoever it names.
  startEmail: {
    scope: "exomem:start:email",
    limit: 5,
    windowSeconds: 60 * 60,
  },
  // The same limit for a browser with a valid device cookie for the address's account
  // (`sign-in-device.ts`), in place of `startEmail`, so a stranger who spends the
  // address's budget cannot stop that browser from getting a code. Only a browser
  // that already signed in to the account can draw it, so it tells nobody more.
  startDevice: {
    scope: "exomem:start:device",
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
  // Each paste uses the cell writer. Bound one tenant’s share of those calls.
  ownerHomePasteTenant: {
    scope: "exomem:owner-home-paste:tenant",
    limit: 12,
    windowSeconds: 60,
  },
  // A download link from Home mints one ticket. A video element can ask again after
  // a seek, but a person plays a few recordings a minute, never 120.
  ownerMediaTicketTenant: {
    scope: "exomem:owner-media-ticket:tenant",
    limit: 120,
    windowSeconds: 60,
  },
  // Each connect asks ListenBrainz about one token, from an address that all cells' owners share.
  // A person pastes a token once, and again after a typo or the question about a new name.
  ownerSourceTokenCheck: {
    scope: "exomem:owner-source-token-check:tenant",
    limit: 10,
    windowSeconds: 10 * 60,
  },
  // Starting the refresh again calls the person's cell once.
  ownerSourceStart: {
    scope: "exomem:owner-source-start:tenant",
    limit: 10,
    windowSeconds: 10 * 60,
  },
  // Questions about a source connection that is not live, per network address. A live one never
  // counts. The broker asks about an ended connection once before the cell's schedule stops, so
  // 600 a minute leaves room for a whole fleet; past it a miss answers 429, which the broker reads
  // as "could not tell" and asks again later.
  sourceConnectionMissNetwork: {
    scope: "exomem:source-connection-miss:network",
    limit: 600,
    windowSeconds: 60,
  },
  // Lookup reservations already permit one request per import at a time.
  ownerImportRecipient: {
    scope: "exomem:owner-import-recipient:tenant",
    limit: 20,
    windowSeconds: 60,
  },
  // The route counts starts by network because all users of an app share its client ID.
  // An office behind one IPv4 address or IPv6 /64 shares 60 starts per 10-minute window.
  // Retries count. Anyone the route refuses can try again after the window ends.
  oauthAuthorizeIp: {
    scope: "exomem:oauth-authorize:ip",
    limit: 60,
    windowSeconds: 10 * 60,
  },
  // Networks in one IPv6 /48 share 500 starts per window. Only requests that pass the /64
  // check count here.
  oauthAuthorizeIpv6Prefix: {
    scope: "exomem:oauth-authorize:ipv6-48",
    limit: 500,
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
  // arriving in one day. This key is the address, or the /64 of an IPv6 address; the coarser key
  // below bounds a holder of many /64s. Neither key bounds the partition against a flood from many
  // networks: the sweep that keeps free slots in it does (`GENERIC_PARTITION_FREE_SLOTS`).
  oauthClientRegisterIp: {
    scope: "exomem:oauth-client-register:ip",
    limit: 500,
    windowSeconds: 10 * 60,
  },
  // The same registration, keyed by the /48 of an IPv6 address, taken after the /64 key (never for
  // IPv4). A /48 holds 65,536 /64s, so under the /64 key alone one holder of a /48 could register
  // 32.8 million in 10 minutes (65,536 x 500) and fill the generic partition by itself. 5,000 in
  // 10 minutes is 30,000 an hour and 720,000 a day, ten /64 keys at their full rate; it cuts a /48
  // holder's rate about 6,500-fold (not the 2^16 that the count of /64s suggests, because the
  // /64 key already allows 500 each), and is still 72 times the load target in one day, so an
  // assistant that registers for every user from one /48 does not meet it. One /48 can no longer
  // fill the partition (500,000, migration 0107) or outrun the sweep; it takes about 17 /48s
  // registering at once to fill it inside an hour, as it takes about 167 IPv4 addresses. The key
  // always applies, on purpose: unrelated customers can share a /48, so a neighbour can spend it
  // and delay that /48's registrations for up to the window, a cost that stays inside the /48,
  // where taking the key only while the partition has room would let a lone /48 holder drain the
  // free slots and fill the partition for everyone.
  oauthClientRegisterIpv6Prefix: {
    scope: "exomem:oauth-client-register:ipv6-48",
    limit: 5_000,
    windowSeconds: 10 * 60,
  },
  // The one limit on a network address at the token endpoint: a coarse ceiling on every call, taken
  // before the form is read, so one network address cannot make the endpoint open unbounded
  // transactions. It never counts a refusal, and a refused credential always gets its real answer:
  // `invalid_client` tells an MCP client to register again, and a stranger who shares an
  // assistant's network address could otherwise withhold it from every user of that assistant.
  // The 256-bit credential space bounds a guesser. Load target (10,000 tenants): all refreshing
  // hourly is 167 a minute; 6,000 absorbs a backlog of about 36 minutes after an outage arriving
  // at once. Traffic that shares an assistant's network address could spend it, but at this value
  // that is a remote lever.
  oauthTokenIp: {
    scope: "exomem:oauth-token:ip",
    limit: 6_000,
    windowSeconds: 60,
  },
  // Live refresh tokens presented again and again under one token family: a client stuck in a
  // retry loop, or a replay, each presentation writing a token row. It is keyed on the family that
  // a real credential names, taken only after the credential lookup found one, so a made-up
  // credential costs no row here. The family, not its grant, is the unit: a grant is unique per
  // user, client and resource, so one client ID used on several devices puts one family per device
  // on one grant, and a limit on the grant would make the devices share one bucket. One credential
  // shared by parallel sessions is the largest honest burst inside a family: the reuse rule admits
  // up to 64 children of one spent token (`MAX_SPENT_TOKEN_REPLACEMENTS`), each an independent
  // chain, and every chain refreshes on the same hour. 65 chains (the 64 and the original) x 2
  // presentations of a still-live token (a refresh, and a retry after a lost reply that overlaps
  // it) = 130 per family in one window, so 200 leaves 70 spare. A loop still stops: at most 200
  // token rows per family in 10 minutes. A person alone refreshes once an hour.
  oauthTokenFamily: {
    scope: "exomem:oauth-token:family",
    limit: 200,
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
  // A coarse ceiling on revocation calls per network address (IPv6 by its /64), like the token
  // endpoint's: an assistant revokes for all its users from a few shared network addresses, so
  // 30 a minute would refuse real users at launch. Each call is one indexed write. Load target
  // (10,000 tenants): all of them disconnecting within ten minutes is 1,000 a minute; 6,000 is six
  // times that and bounds the writes one network address can cause.
  oauthRevokeIp: {
    scope: "exomem:oauth-revoke:ip",
    limit: 6_000,
    windowSeconds: 60,
  },
  mcpIdentity: {
    scope: "exomem:mcp:identity",
    limit: 300,
    windowSeconds: 60,
  },
  // Resumable session parts run back to back for hours
  // beside MCP calls; their own bucket (add-cloud-upload-sessions D7) keeps them
  // off the MCP identity's, twice its size since parts arrive one after another.
  uploadSessionIdentity: {
    scope: "exomem:upload-session:identity",
    limit: 600,
    windowSeconds: 60,
  },
  // Sends and status reads with one pass of an upload link, taken before the login's own limit
  // (take-a-file-by-link D3), so the holder of one link cannot use up the limit of the person's other
  // links. The page of one send asks at most 14 times in a minute.
  uploadPagePass: {
    scope: "exomem:upload-page:pass",
    limit: 20,
    windowSeconds: 60,
  },
  // Sends and status reads of upload links, per login (take-a-file-by-link D3). Whoever holds a link
  // spends only this bucket, never the one of the person's apps.
  uploadPageLogin: {
    scope: "exomem:upload-page:login",
    limit: 60,
    windowSeconds: 60,
  },
  // Wrong sign-in codes from a browser with a valid device cookie for the account (`sign-in-device.ts`),
  // per browser. Such a browser spends only this budget, never the account's or the network
  // address's, so a stranger's wrong codes cannot lock it out. Only someone at that browser can
  // spend it. Once it is spent, the browser's tries count as an unknown browser's, so the
  // operator's unlock, which clears the account's budget, lets that browser sign in again.
  // Twenty a day leaves a person room for typos. A row outlives its tries only for a browser
  // that missed.
  signInCodeFailureDevice: {
    scope: "exomem:sign-in-code-failure:device",
    limit: 20,
    windowSeconds: 24 * 60 * 60,
  },
  // Wrong sign-in codes for one account from every browser that is not known to it, across every
  // sign-in email: the bound on guessing. Each try takes one unit in one conditional statement
  // before its code is compared, and a right code gives it back, so parallel tries across every
  // live code never pass it and a right code never fills it. Twenty a day is 7,300 tries a year
  // against codes of a million values: about 0.7 % a year for a stranger who spends it every
  // day. A stranger who spends it locks out only browsers without a valid device cookie for it;
  // the operator clears it with the sign-in unlock (runbook, "Unlock sign-in codes").
  signInCodeFailureAccount: {
    scope: "exomem:sign-in-code-failure:account",
    limit: 20,
    windowSeconds: 24 * 60 * 60,
  },
  // The same bound for a new person's start or invitation code, per email address, because that
  // person has no account yet and so no known browser. At 10,000 tenants arriving once each, a
  // row exists only for an email address that missed, so at most 10,000 rows a day, each purged
  // with the other buckets after the longest window.
  signInCodeFailureEmail: {
    scope: "exomem:sign-in-code-failure:email",
    limit: 20,
    windowSeconds: 24 * 60 * 60,
  },
  // Wrong codes from one network address (IPv6 by its /64) from unknown browsers, for an owner's
  // and a new person's code alike, so a guesser cannot spread tries over many email addresses
  // from one place. Taken before the try and given back on a right code, so a right code costs
  // nothing; a shared egress that signs people in holds a row only while their tries are in
  // flight. Fifty an hour lets about ten people behind one office network address each miss five
  // times. A row outlives its tries only for a network address that missed, so 10,000 tenants
  // arriving once each cost at most 10,000 rows.
  signInCodeFailureNetwork: {
    scope: "exomem:sign-in-code-failure:network",
    limit: 50,
    windowSeconds: 60 * 60,
  },
  // Passkey and authenticator-app options, per network address (decision 4): the sign-in options
  // route reads no account, so this write is its only database work. A page asks again only
  // after an expired challenge, so 120 in 10 minutes leaves room for an office behind one address.
  signInFactorOptionsNetwork: {
    scope: "exomem:sign-in-factor-options:network",
    limit: 120,
    windowSeconds: 10 * 60,
  },
  // A recovery session's misses at its email check (decision 8). An owner session keeps this
  // budget on its row (`factor_check_misses`); a recovery session has no such column and lasts
  // an hour, so the same ten misses live here, keyed by the recovery session.
  recoverySessionCheckFailure: {
    scope: "exomem:recovery-session-check-failure",
    limit: 10,
    windowSeconds: 60 * 60,
  },
  // The sign-in reset's bounded proofs, per network address plus the typed address
  // (add-sign-in-reset decision 4): a passkey draws none, an app-code pair draws this — the
  // app's miss counter never runs on this path; against guessing, the pair itself is the
  // bound, its hit chance the square of one code's. A code key is a 128-bit secret, so its
  // signature proof draws no lane at all.
  signInResetAppNetwork: {
    scope: "exomem:sign-in-reset-app:network",
    ...APP_PAIR_TRIES,
  },
  // A lock ceremony's pairs for a locked app, per owner session: a tenant key would let a thief's
  // session spend the owner's tries, and a new session needs a sign-in factor the thief lacks.
  // A right pair gives its unit back.
  tenantLockAppPairSession: {
    scope: "exomem:tenant-lock-app-pair:session",
    ...APP_PAIR_TRIES,
  },
  // The code-key challenge's own bound, per network plus the typed address (decision 4):
  // asking for a challenge spends nothing of the cancel's tries.
  signInResetCodeChallenge: {
    scope: "exomem:sign-in-reset-code-challenge:network",
    limit: 30,
    windowSeconds: 60 * 60,
  },
  // One generous bound over every cancel-page route per network (decision 4), whatever address
  // is typed: it caps the routes' bounded work when many typed addresses share a network, the
  // way `signInCodeFailureNetwork` caps sign-in. Two hundred an hour leaves an office far more
  // than its real cancels; a spent lane refuses even a right signature from that network — the
  // owner cancels from another network or by a passkey sign-in on Home.
  signInResetCancelNetwork: {
    scope: "exomem:sign-in-reset-cancel:network",
    limit: 200,
    windowSeconds: 60 * 60,
  },
  // Email-check sends per account: as many as start emails per address, so the check cannot be
  // used to flood the owner's mailbox.
  sessionEmailCheckSend: {
    scope: "exomem:session-email-check-send",
    limit: 5,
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

/**
 * The network that holds a pending app authorization, as a keyed digest: enough to count one
 * network's rows, and no address in the row.
 */
export function pendingAuthorizationNetworkDigest(network: string): Buffer {
  return Buffer.from(
    hashRateLimitKey(
      { ...EXOMEM_RATE_LIMITS.oauthAuthorizeIp, scope: "exomem:oauth-pending:network" },
      network
    ),
    "hex"
  );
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

// For a limit that counts only failures, when parallel attempts must not pass it: take a unit
// before the attempt, and give it back when the attempt succeeds or is never made.
export async function giveBackExomemRateLimit(
  rule: ExomemRateLimitRule,
  value: string
): Promise<void> {
  await giveBackRateLimit({ scope: rule.scope, keyDigest: hashRateLimitKey(rule, value) });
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

/**
 * One text form for a network address, so two spellings of one address share a budget: an IPv6
 * address in its compressed lower-case form (the WHATWG URL serializer's), anything else as
 * given. The start route keys `startIp` by it, and the operator's unlock clears that key.
 */
export function canonicalNetworkAddress(address: string): string {
  if (isIP(address) !== 6) return address;
  return new URL(`http://[${address}]/`).hostname.slice(1, -1);
}

export function normalizedEmailRateLimitKey(value: string): string {
  return value.trim().toLowerCase();
}
