import { type ExomemThemeChoice } from "@/lib/exomem/theme";
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { after } from "next/server";
import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import {
  OWNER_SIGN_IN_TTL_MS,
  SIGN_IN_CODE_MAX_ATTEMPTS,
  type StartLimit,
} from "@/lib/exomem/access-limits";
import {
  countInviteCodeAttempt,
  countSignInCodeAttempt,
  createMagicAccessToken,
  findInviteCodeEmail,
  findSignInCodeAccount,
  redeemMagicAccessTokenAtomic,
  type CreateMagicAccessTokenInput,
  type RedeemMagicAccessTokenInput,
  type RedeemedMagicAccess,
} from "./db";
import { dispatchQueuedEmailsSoon } from "./email-outbox";
import { exomemErrors } from "./errors";
import { buildOperationalEvent, emitOperationalEvent } from "./observability";
import {
  EXOMEM_RATE_LIMITS,
  exomemRateLimitHasRoom,
  normalizedEmailRateLimitKey,
  takeExomemRateLimit,
} from "./rate-limit";
import {
  selfServeAdmissionMode,
  startSelfServeAtomic,
  type SelfServeAdmissionMode,
  type StartResult,
} from "./self-serve-admission";
import { mintSessionMaterial, type SessionMaterial } from "./sessions";
import {
  constantTimeSecretEqual,
  encryptSecret,
  generateExternalToken,
  inviteCodePurpose,
  signInCodeForTokenDigest,
  tokenDigest,
  type EmailedCodePurpose,
  type RandomBytesSource,
  type SecretEnvelope,
} from "./security";

const EMAIL = /^[^\s<>"'`&]+@[^\s<>"'`&]+\.[^\s<>"'`&]+$/;

/**
 * Every start request that passed the bot check takes at least this long,
 * whatever its outcome, so its timing does not tell whether the address owns
 * an Exomem, was admitted or was queued.
 */
const START_RESPONSE_FLOOR_MS = 600;

export type AccessDependencies = {
  now: () => Date;
  randomBytes: RandomBytesSource;
  admissionMode: () => SelfServeAdmissionMode;
  startSelfServe: (input: {
    emailNormalized: string;
    timeZone: string | null;
    emailScheme: ExomemEmailScheme | null;
    themeChoice?: ExomemThemeChoice | null;
    browserChallengeDigest: Buffer;
    mode: "waitlist" | "open";
  }) => Promise<StartResult>;
  /** Sends the outbox rows the request queued, once their transaction has committed. */
  dispatchQueuedEmails: (
    emailIds: readonly string[],
    options: { requestId?: string }
  ) => Promise<void>;
  createMagicAccessToken: (
    input: CreateMagicAccessTokenInput
  ) => Promise<{ tokenId: string; deliveryId: string; emailNormalized?: string } | null>;
  encryptDeliverySecret: (value: string) => SecretEnvelope;
  redeemMagicAccessTokenAtomic: (
    input: RedeemMagicAccessTokenInput
  ) => Promise<RedeemedMagicAccess | null>;
  takeRateLimit: (
    rule: (typeof EXOMEM_RATE_LIMITS)[keyof typeof EXOMEM_RATE_LIMITS],
    value: string
  ) => Promise<boolean>;
  /** Waits out the rest of the response floor, from a `performance.now()` start. */
  completeStartRequest: (startedAtMs: number) => Promise<void>;
  /** Runs work once the response has been sent. */
  afterResponse: (work: () => Promise<void>) => Promise<void>;
};

/** Waits out the rest of the start response floor. The sign-in code route pads its answers to the same floor. */
export async function padStartResponse(startedAtMs: number): Promise<void> {
  const elapsedMs = performance.now() - startedAtMs;
  const remainingMs = START_RESPONSE_FLOOR_MS - elapsedMs;
  if (remainingMs > 0) {
    // A timer can fire up to about 1 ms early against performance.now(), so wait
    // again until the floor has really passed.
    let waitMs = remainingMs;
    while (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.ceil(waitMs)));
      waitMs = START_RESPONSE_FLOOR_MS - (performance.now() - startedAtMs);
    }
    return;
  }
  // An overrun is the one case where timing can still differ by outcome, so
  // it is recorded, content-free, to show whether the floor needs raising.
  emitOperationalEvent(
    buildOperationalEvent({
      event: "access.start.floor_overrun",
      outcome: "succeeded",
      durationBucket: elapsedMs < 1_000 ? "lt_1s" : elapsedMs < 3_000 ? "lt_3s" : "ge_3s",
    })
  );
}

async function runAfterResponse(work: () => Promise<void>): Promise<void> {
  try {
    after(work);
  } catch {
    // Outside a request (a script or a test) no response waits, so the work runs now.
    // In production this would put the capacity lock wait back into the response time.
    emitOperationalEvent(
      buildOperationalEvent({ event: "access.start.ran_before_response", outcome: "succeeded" })
    );
    await work();
  }
}

/** Logs, content-free, that a rate limit refused this start request, so a person who got no email can be explained. */
function emitStartSuppressed(limit: StartLimit, requestId?: string): void {
  emitOperationalEvent(
    buildOperationalEvent({
      event: "access.start.suppressed",
      outcome: "denied",
      errorCode: "RATE_LIMITED",
      limit,
      requestId,
    })
  );
}

function emitStartFailed(): void {
  emitOperationalEvent(
    buildOperationalEvent({
      event: "access.start.failed",
      outcome: "failed",
      errorCode: "INTERNAL_ERROR",
    })
  );
}

function defaults(): AccessDependencies {
  return {
    now: () => new Date(),
    randomBytes: nodeRandomBytes,
    admissionMode: () => selfServeAdmissionMode(),
    startSelfServe: (input) => startSelfServeAtomic(input),
    dispatchQueuedEmails: (emailIds, options) => dispatchQueuedEmailsSoon(emailIds, options),
    createMagicAccessToken,
    encryptDeliverySecret: (value) => encryptSecret(value),
    redeemMagicAccessTokenAtomic,
    takeRateLimit: takeExomemRateLimit,
    completeStartRequest: padStartResponse,
    afterResponse: runAfterResponse,
  };
}

function withDefaults(dependencies?: Partial<AccessDependencies>): AccessDependencies {
  return { ...defaults(), ...dependencies };
}

export function normalizeAccessEmail(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 254 || !EMAIL.test(normalized)) {
    throw exomemErrors.invalidEmail();
  }
  return normalized;
}

/**
 * Queues a sign-in link (email 01) for the owner of an Exomem. Returns
 * the private delivery ID, or `null` when the address owns none.
 */
async function queueOwnerSignInLink(
  deps: AccessDependencies,
  emailNormalized: string,
  browserChallengeDigest: Buffer,
  timeZone: string | null,
  emailScheme: ExomemEmailScheme | null,
  themeChoice: ExomemThemeChoice | null
): Promise<string | null> {
  const token = generateExternalToken(deps.randomBytes);
  const digest = tokenDigest(token);
  if (!digest) throw exomemErrors.accessTokenInvalid();
  const expiresAt = new Date(deps.now().getTime() + OWNER_SIGN_IN_TTL_MS);
  const deliverySecretCiphertext = deps.encryptDeliverySecret(
    JSON.stringify({
      version: 1,
      purpose: "magic_link",
      emailNormalized,
      token,
      expiresAt: expiresAt.toISOString(),
      // Delivery-only fallback; this never changes the account time zone.
      timeZone,
      // Delivery-only too; this never changes the account's email scheme.
      emailScheme,
      themeChoice,
    })
  );
  const created = await deps.createMagicAccessToken({
    emailNormalized,
    tokenDigest: digest,
    browserChallengeDigest,
    expiresAt,
    deliverySecretCiphertext,
  });
  return created?.deliveryId ?? null;
}

/**
 * "Start with your email", after the bot check has passed: one request for
 * new and returning people. The caller always answers the same way, and the
 * email carries the outcome:
 *
 * - an owner of an Exomem gets a sign-in link (email 01);
 * - anybody else gets what `startSelfServeAtomic` decides: a start link, a
 *   waitlist place or a note that they still wait, or a note that an
 *   invitation to the address is waiting.
 *
 * The three rate limits run before any branch, so a limited request does the
 * same work whoever it names. A request that the address limit refused is
 * reported as `limitedBy`, which names the limit that refused it, so the page
 * says that this request sent nothing and why. No branch sends mail
 * itself: each writes an outbox row in the transaction that records its
 * outcome, and the self-serve branch sends that row as soon as the
 * transaction commits (the delivery job is the fallback). The response is held
 * to `START_RESPONSE_FLOOR_MS`. The self-serve branch runs after the
 * response: its outcome never changes the answer, and its wait on the Cloud
 * capacity lock, which the owner branch never takes, would otherwise show in
 * the response time.
 *
 * A failure inside a branch is logged content-free and still answers
 * "accepted", because a failure status from one branch only would tell the
 * caller which branch ran. A failure of the rate-limit store comes before
 * any branch and fails every request alike, so it is thrown.
 */
export async function requestStart(
  input: {
    email: string;
    networkKey: string;
    browserChallengeDigest: Buffer;
    timeZone: string | null;
    emailScheme: ExomemEmailScheme | null;
    themeChoice?: ExomemThemeChoice | null;
    browserKey?: string;
    /** Names the request in the dispatch's content-free log events. */
    requestId?: string;
  },
  dependencies?: Partial<AccessDependencies>
): Promise<{ accepted: true; deliveryId?: string; limitedBy?: StartLimit }> {
  const deps = withDefaults(dependencies);
  const startedAtMs = performance.now();
  try {
    const networkAllowed = await deps.takeRateLimit(EXOMEM_RATE_LIMITS.startIp, input.networkKey);
    if (!networkAllowed) {
      emitStartSuppressed("ip", input.requestId);
      return { accepted: true, limitedBy: "ip" };
    }
    if (
      input.browserKey &&
      !(await deps.takeRateLimit(EXOMEM_RATE_LIMITS.startBrowser, input.browserKey))
    ) {
      emitStartSuppressed("browser", input.requestId);
      return { accepted: true, limitedBy: "browser" };
    }
    const addressAllowed = await deps.takeRateLimit(
      EXOMEM_RATE_LIMITS.startEmail,
      normalizedEmailRateLimitKey(input.email)
    );
    if (!addressAllowed) {
      emitStartSuppressed("address", input.requestId);
      return { accepted: true, limitedBy: "address" };
    }

    let emailNormalized: string;
    try {
      emailNormalized = normalizeAccessEmail(input.email);
    } catch {
      return { accepted: true };
    }

    try {
      const deliveryId = await queueOwnerSignInLink(
        deps,
        emailNormalized,
        input.browserChallengeDigest,
        input.timeZone,
        input.emailScheme,
        input.themeChoice ?? null
      );
      if (deliveryId) {
        return { accepted: true, deliveryId };
      }
      const mode = deps.admissionMode();
      await deps.afterResponse(async () => {
        try {
          const { emailId } = await deps.startSelfServe({
            emailNormalized,
            timeZone: input.timeZone,
            emailScheme: input.emailScheme,
            themeChoice: input.themeChoice,
            browserChallengeDigest: input.browserChallengeDigest,
            mode,
          });
          // The row is committed: send it now rather than at the next job run.
          if (emailId) await deps.dispatchQueuedEmails([emailId], { requestId: input.requestId });
        } catch {
          emitStartFailed();
        }
      });
    } catch {
      emitStartFailed();
    }
    return { accepted: true };
  } finally {
    await deps.completeStartRequest(startedAtMs);
  }
}

export async function redeemMagicLink(
  input: {
    token: string;
    browserChallenge?: string | null;
    expectedEmail?: string;
    timeZone?: string | null;
    emailScheme?: ExomemEmailScheme | null;
    themeChoice?: ExomemThemeChoice | null;
  },
  dependencies?: Partial<AccessDependencies>
): Promise<RedeemedMagicAccess & SessionMaterial> {
  const deps = withDefaults(dependencies);
  const digest = tokenDigest(input.token);
  if (!digest) throw exomemErrors.accessTokenInvalid();
  const browserChallengeDigest = input.browserChallenge
    ? tokenDigest(input.browserChallenge)
    : null;
  const expectedEmailNormalized =
    input.expectedEmail === undefined ? null : normalizeAccessEmail(input.expectedEmail);
  if (!browserChallengeDigest && expectedEmailNormalized === null)
    throw exomemErrors.emailConfirmationRequired();
  const session = mintSessionMaterial({
    now: deps.now(),
    randomBytes: deps.randomBytes,
  });
  const row = await deps.redeemMagicAccessTokenAtomic({
    tokenDigest: digest,
    browserChallengeDigest,
    expectedEmailNormalized,
    sessionDigest: session.sessionDigest,
    csrfDigest: session.csrfDigest,
    sessionExpiresAt: session.expiresAt,
    timeZone: input.timeZone ?? null,
    emailScheme: input.emailScheme ?? null,
    themeChoice: input.themeChoice ?? null,
  });
  if (!row)
    throw expectedEmailNormalized === null
      ? exomemErrors.emailConfirmationRequired()
      : exomemErrors.accessTokenInvalid();
  return { ...row, ...session };
}

/** What the sign-in code needs beyond the link's own redeem path. */
export type SignInCodeDependencies = Pick<
  AccessDependencies,
  "now" | "randomBytes" | "redeemMagicAccessTokenAtomic" | "takeRateLimit"
> & {
  /** Whether a failures-only limit would admit one more, without taking a unit. */
  rateLimitHasRoom: (
    rule: (typeof EXOMEM_RATE_LIMITS)[keyof typeof EXOMEM_RATE_LIMITS],
    value: string
  ) => Promise<boolean>;
  findSignInCodeAccount: typeof findSignInCodeAccount;
  countSignInCodeAttempt: typeof countSignInCodeAttempt;
  findInviteCodeEmail: typeof findInviteCodeEmail;
  countInviteCodeAttempt: typeof countInviteCodeAttempt;
};

/** Where a refused sign-in code stopped. A fixed set for the content-free log; the answer never names it. */
export type SignInCodeRefusalStage = "budget" | "no_live_link" | "mismatch" | "link_gone";

/** Every stage the code route logs: the redeem stages plus the two it refuses before redeeming. */
export type SignInCodeRouteRefusalStage = SignInCodeRefusalStage | "no_challenge" | "bad_format";

export type SignInCodeOutcome =
  /** An owner's code: this is the session of the link it consumed. */
  | { ok: true; kind: "sign_in"; session: RedeemedMagicAccess & SessionMaterial }
  /** A new person's code was right. The route redeems the invitation, as opening its link does. */
  | { ok: true; kind: "invite"; inviteDigest: Buffer }
  | { ok: false; stage: SignInCodeRefusalStage };

/**
 * Checks the six-digit code of an emailed link typed in the browser that asked for the email, in
 * place of opening the link. The code and the link are one credential: an owner's code consumes
 * the same row through `redeemMagicAccessTokenAtomic`, so each refuses once the other has been
 * used. A new person's code, from a start or an invitation email, returns the invitation's
 * digest for the route to redeem the way the link does. Only the browser that holds the
 * challenge of the request that sent the email can use the code.
 *
 * Two failure budgets are read first: the owner's account or a new person's email address, and
 * the caller's network address. Then the try is counted against the link in one statement, and
 * only then is the code compared. A miss takes one unit from each budget. A budget that is spent
 * refuses the code and never the link. `code` is already normalised to six digits, and `network`
 * is the caller's rate-limit key for its network address.
 */
export async function redeemSignInCode(
  input: {
    code: string;
    browserChallenge: string;
    /** The caller's network address as a rate-limit key (`clientNetworkKey`). */
    network: string;
    /** What the link's redeem records for the account, from the window that redeems. */
    timeZone?: string | null;
    emailScheme?: ExomemEmailScheme | null;
    themeChoice?: ExomemThemeChoice | null;
  },
  dependencies?: Partial<SignInCodeDependencies>
): Promise<SignInCodeOutcome> {
  const deps: SignInCodeDependencies = {
    ...defaults(),
    rateLimitHasRoom: exomemRateLimitHasRoom,
    findSignInCodeAccount,
    countSignInCodeAttempt,
    findInviteCodeEmail,
    countInviteCodeAttempt,
    ...dependencies,
  };
  const browserChallengeDigest = tokenDigest(input.browserChallenge);
  if (!browserChallengeDigest) return { ok: false, stage: "no_live_link" };

  // An owner's link comes first; a browser that asked for an email holds one challenge, so at
  // most one of the two matches.
  const account = await deps.findSignInCodeAccount(browserChallengeDigest);
  const person = account ? null : await deps.findInviteCodeEmail(browserChallengeDigest);
  if (!account && !person) return { ok: false, stage: "no_live_link" };
  const rule = account
    ? EXOMEM_RATE_LIMITS.signInCodeFailureAccount
    : EXOMEM_RATE_LIMITS.signInCodeFailureEmail;
  const budgetKey = account
    ? account.tenantId
    : normalizedEmailRateLimitKey(person!.emailNormalized);
  const networkRule = EXOMEM_RATE_LIMITS.signInCodeFailureNetwork;
  if (
    !(await deps.rateLimitHasRoom(rule, budgetKey)) ||
    !(await deps.rateLimitHasRoom(networkRule, input.network))
  ) {
    return { ok: false, stage: "budget" };
  }

  let counted: { tokenDigest: Buffer; purpose: EmailedCodePurpose } | null;
  if (account) {
    const owner = await deps.countSignInCodeAttempt({
      browserChallengeDigest,
      tenantId: account.tenantId,
      maxAttempts: SIGN_IN_CODE_MAX_ATTEMPTS,
    });
    counted = owner && { tokenDigest: owner.tokenDigest, purpose: "sign_in" };
  } else {
    const invite = await deps.countInviteCodeAttempt({
      browserChallengeDigest,
      emailNormalized: person!.emailNormalized,
      maxAttempts: SIGN_IN_CODE_MAX_ATTEMPTS,
    });
    counted = invite && {
      tokenDigest: invite.tokenDigest,
      purpose: inviteCodePurpose(invite.selfServe),
    };
  }
  if (!counted) return { ok: false, stage: "no_live_link" };
  if (
    !constantTimeSecretEqual(
      signInCodeForTokenDigest(counted.tokenDigest, counted.purpose),
      input.code
    )
  ) {
    await deps.takeRateLimit(rule, budgetKey);
    await deps.takeRateLimit(networkRule, input.network);
    return { ok: false, stage: "mismatch" };
  }
  if (!account) return { ok: true, kind: "invite", inviteDigest: counted.tokenDigest };

  const session = mintSessionMaterial({ now: deps.now(), randomBytes: deps.randomBytes });
  const row = await deps.redeemMagicAccessTokenAtomic({
    tokenDigest: counted.tokenDigest,
    browserChallengeDigest,
    expectedEmailNormalized: null,
    sessionDigest: session.sessionDigest,
    csrfDigest: session.csrfDigest,
    sessionExpiresAt: session.expiresAt,
    timeZone: input.timeZone ?? null,
    emailScheme: input.emailScheme ?? null,
    themeChoice: input.themeChoice ?? null,
  });
  // The link was used, replaced or expired between the count and the redeem.
  if (!row) return { ok: false, stage: "link_gone" };
  return { ok: true, kind: "sign_in", session: { ...row, ...session } };
}
