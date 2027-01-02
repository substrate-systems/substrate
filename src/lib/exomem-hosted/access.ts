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
  findOwnerTenantId,
  findSignInCodeAccount,
  RECOVERY_SESSION_TTL_MS,
  redeemMagicAccessTokenAtomic,
  type CreateMagicAccessTokenInput,
  type RedeemMagicAccessTokenInput,
  type RedeemedAccess,
  type RedeemedSignIn,
} from "./db";
import { dispatchQueuedEmailsSoon } from "./email-outbox";
import { exomemErrors } from "./errors";
import { buildOperationalEvent, emitOperationalEvent } from "./observability";
import {
  EXOMEM_RATE_LIMITS,
  giveBackExomemRateLimit,
  normalizedEmailRateLimitKey,
  takeExomemRateLimit,
} from "./rate-limit";
import { recordBrowserSignIn, type SigningInBrowser } from "./recorded-browsers";
import {
  selfServeAdmissionMode,
  startSelfServeAtomic,
  type SelfServeAdmissionMode,
  type StartResult,
} from "./self-serve-admission";
import { mintSessionMaterial, type SessionMaterial } from "./sessions";
import { knownSignInDevice, signInDeviceCookieWellFormed } from "./sign-in-device";
import {
  constantTimeSecretEqual,
  digestSecret,
  encryptSecret,
  generateExternalToken,
  inviteCodePurpose,
  signInCodeForTokenDigest,
  tokenDigest,
  type EmailedCodePurpose,
  type RandomBytesSource,
  type SecretEnvelope,
} from "./security";

// Real addresses hold an apostrophe or "&" before the @, never after it.
const EMAIL = /^[^\s<>"`]+@[^\s<>"'`&]+\.[^\s<>"'`&]+$/;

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
    startBrowserDigest?: Buffer | null;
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
  /** The live account an address owns, read only for a browser that sent a device cookie. */
  findOwnerTenantId: (emailNormalized: string) => Promise<string | null>;
  encryptDeliverySecret: (value: string) => SecretEnvelope;
  redeemMagicAccessTokenAtomic: (
    input: RedeemMagicAccessTokenInput
  ) => Promise<RedeemedSignIn | null>;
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
    findOwnerTenantId,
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
 * Queues a sign-in email (01) for the owner of an Exomem: its code, derived from a token that
 * never leaves the server. Returns
 * the private delivery ID, or `null` when the address owns none.
 */
async function queueOwnerSignInLink(
  deps: AccessDependencies,
  emailNormalized: string,
  browserChallengeDigest: Buffer,
  startBrowserDigest: Buffer | null,
  signInDevice: string | null,
  timeZone: string | null,
  emailScheme: ExomemEmailScheme | null,
  themeChoice: ExomemThemeChoice | null
): Promise<string | null> {
  // Only the digest is kept: the code is derived from it, and nothing redeems the token itself.
  const digest = tokenDigest(generateExternalToken(deps.randomBytes));
  if (!digest) throw exomemErrors.accessTokenInvalid();
  const expiresAt = new Date(deps.now().getTime() + OWNER_SIGN_IN_TTL_MS);
  const deliverySecretCiphertext = deps.encryptDeliverySecret(
    JSON.stringify({
      version: 1,
      purpose: "magic_link",
      emailNormalized,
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
    startBrowserDigest,
    signInDeviceDigest: signInDevice === null ? null : digestSecret(signInDevice),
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
 * - an owner of an Exomem gets a sign-in code (email 01);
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
    /** The browser's device cookie (`sign-in-device.ts`), when it sent one. */
    deviceCookie?: string | null;
    /** Names the request in the dispatch's content-free log events. */
    requestId?: string;
  },
  dependencies?: Partial<AccessDependencies>
): Promise<{
  accepted: true;
  deliveryId?: string;
  limitedBy?: StartLimit;
  /** The per-address budget that refused the request, so the caller can read its wait. */
  addressBudget?: StartAddressBudget;
}> {
  const deps = withDefaults(dependencies);
  const startedAtMs = performance.now();
  try {
    // A browser with a valid device cookie for the address's account draws its own per-address
    // budget, so a stranger who spends the address's budget cannot keep it from a code. Only a
    // valid cookie for that account changes anything, and its holder already signed in there;
    // without one the request does exactly what it always did. Read inside the time floor.
    const signInDevice = await knownStartDevice(deps, input.email, input.deviceCookie ?? null);
    const addressBudget: StartAddressBudget = signInDevice
      ? [EXOMEM_RATE_LIMITS.startDevice, signInDevice]
      : [EXOMEM_RATE_LIMITS.startEmail, normalizedEmailRateLimitKey(input.email)];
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
    if (!(await deps.takeRateLimit(...addressBudget))) {
      emitStartSuppressed("address", input.requestId);
      return { accepted: true, limitedBy: "address", addressBudget };
    }

    let emailNormalized: string;
    try {
      emailNormalized = normalizeAccessEmail(input.email);
    } catch {
      return { accepted: true };
    }
    // Names the browser across its requests, as each request mints a new challenge: a new code
    // replaces only the earlier codes, and queued emails, of the same browser.
    const startBrowserDigest = input.browserKey ? digestSecret(input.browserKey) : null;

    try {
      const deliveryId = await queueOwnerSignInLink(
        deps,
        emailNormalized,
        input.browserChallengeDigest,
        startBrowserDigest,
        signInDevice,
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
            startBrowserDigest,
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

type CodeFailureRule = (typeof EXOMEM_RATE_LIMITS)[keyof typeof EXOMEM_RATE_LIMITS];

/** The per-address start budget a request draws: the address's, or a known browser's own. */
export type StartAddressBudget = [CodeFailureRule, string];

/** The device budget key of a browser that signed in to the address's account, else null. */
async function knownStartDevice(
  deps: AccessDependencies,
  email: string,
  deviceCookie: string | null
): Promise<string | null> {
  if (!signInDeviceCookieWellFormed(deviceCookie)) return null;
  let emailNormalized: string;
  try {
    emailNormalized = normalizeAccessEmail(email);
  } catch {
    return null;
  }
  const tenantId = await deps.findOwnerTenantId(emailNormalized);
  return tenantId ? knownSignInDevice(deviceCookie, tenantId) : null;
}

/** What the sign-in code needs. */
export type SignInCodeDependencies = Pick<
  AccessDependencies,
  "now" | "randomBytes" | "redeemMagicAccessTokenAtomic" | "takeRateLimit"
> & {
  /** Gives back a failures-only unit that a right code, or a try that compared nothing, took. */
  giveBackRateLimit: (
    rule: (typeof EXOMEM_RATE_LIMITS)[keyof typeof EXOMEM_RATE_LIMITS],
    value: string
  ) => Promise<void>;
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
  /** An owner's code: this is the session of the sign-in token it consumed. */
  | { ok: true; kind: "sign_in"; session: RedeemedAccess & SessionMaterial }
  /** An owner's code for an account with a factor: the second step, by its cookie's secret. */
  | { ok: true; kind: "second_step"; tenantId: string; pendingSecret: string }
  /** An owner's code for an account pending enrolment: a recovery session, never an owner session. */
  | { ok: true; kind: "recovery"; tenantId: string; recovery: SessionMaterial }
  /** A new person's code was right. The route redeems the invitation. */
  | { ok: true; kind: "invite"; inviteDigest: Buffer }
  | { ok: false; stage: SignInCodeRefusalStage };

/**
 * Checks the six-digit code from an email, typed in the browser that asked for the email. The
 * code is derived from the email's token, which never leaves the server: an owner's code consumes
 * that token's row through `redeemMagicAccessTokenAtomic`. A new person's code, from a start or an
 * invitation email, has a credential of its own and returns the invitation's digest for the route
 * to redeem. Only the browser that holds the challenge of the request that sent the email can use
 * the code.
 *
 * Each try takes one unit from its failure budgets before anything else, each in one conditional
 * statement, so parallel tries across every live code of the account never compare more wrong
 * codes than the budgets allow. A browser with a valid device cookie for the owner's account
 * (`sign-in-device.ts`) takes from its own budget while it has room. Every other browser, and a
 * new person's, takes from the account's or the email address's budget and the caller's network
 * address's. Then the try is counted against the token in one statement, and only then is the code
 * compared. A miss keeps the units; a right code, or a try that compares nothing, gives them back.
 * While a budget is spent, every code it covers is refused, and a new email does not reset it.
 * `code` arrives already normalised to six digits by the route.
 */
export async function redeemSignInCode(
  input: {
    code: string;
    browserChallenge: string;
    /** The caller's network address as a rate-limit key (`clientNetworkKey`). */
    network: string;
    browser: SigningInBrowser;
    /** The app request's form nonce, which a second step carries. */
    formNonce?: string | null;
    /** What the redeem records for the account, from the window that redeems. */
    timeZone?: string | null;
    emailScheme?: ExomemEmailScheme | null;
    themeChoice?: ExomemThemeChoice | null;
  },
  dependencies?: Partial<SignInCodeDependencies>
): Promise<SignInCodeOutcome> {
  const deps: SignInCodeDependencies = {
    ...defaults(),
    giveBackRateLimit: giveBackExomemRateLimit,
    findSignInCodeAccount,
    countSignInCodeAttempt,
    findInviteCodeEmail,
    countInviteCodeAttempt,
    ...dependencies,
  };
  const browserChallengeDigest = tokenDigest(input.browserChallenge);
  if (!browserChallengeDigest) return { ok: false, stage: "no_live_link" };

  // An owner's token comes first; a browser that asked for an email holds one challenge, so at
  // most one of the two matches.
  const account = await deps.findSignInCodeAccount(browserChallengeDigest);
  const person = account ? null : await deps.findInviteCodeEmail(browserChallengeDigest);
  if (!account && !person) return { ok: false, stage: "no_live_link" };
  // Each budget pairs a rule with its key. A known browser with room spends only its own budget,
  // so a stranger's misses cannot lock it out; once it is spent, it counts as unknown.
  const device = account ? knownSignInDevice(input.browser.deviceCookie, account.tenantId) : null;
  const deviceBudget: [CodeFailureRule, string] | null = device
    ? [EXOMEM_RATE_LIMITS.signInCodeFailureDevice, device]
    : null;
  let taken: [CodeFailureRule, string][] = [];
  const giveBack = async () => {
    for (const [rule, key] of taken) await deps.giveBackRateLimit(rule, key);
  };
  if (deviceBudget && (await deps.takeRateLimit(...deviceBudget))) {
    taken = [deviceBudget];
  } else {
    const budgets: [CodeFailureRule, string][] = [
      account
        ? [EXOMEM_RATE_LIMITS.signInCodeFailureAccount, account.tenantId]
        : [
            EXOMEM_RATE_LIMITS.signInCodeFailureEmail,
            normalizedEmailRateLimitKey(person!.emailNormalized),
          ],
      [EXOMEM_RATE_LIMITS.signInCodeFailureNetwork, input.network],
    ];
    for (const budget of budgets) {
      if (!(await deps.takeRateLimit(...budget))) {
        await giveBack();
        return { ok: false, stage: "budget" };
      }
      taken.push(budget);
    }
  }

  // A database error from here to the compare throws and keeps the units taken: a guesser cannot
  // use errors to try codes past the budgets, and a person loses at most one try per error.
  let counted: { tokenDigest: Buffer; inviteDigest?: Buffer; purpose: EmailedCodePurpose } | null;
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
      tokenDigest: invite.codeDigest,
      inviteDigest: invite.inviteDigest,
      purpose: inviteCodePurpose(invite.selfServe),
    };
  }
  if (!counted) {
    await giveBack();
    return { ok: false, stage: "no_live_link" };
  }
  if (
    !constantTimeSecretEqual(
      signInCodeForTokenDigest(counted.tokenDigest, counted.purpose),
      input.code
    )
  ) {
    return { ok: false, stage: "mismatch" };
  }
  // A right code costs nothing: its units go back before the redeem.
  await giveBack();
  if (!account) return { ok: true, kind: "invite", inviteDigest: counted.inviteDigest! };

  const session = mintSessionMaterial({ now: deps.now(), randomBytes: deps.randomBytes });
  // Minted up front, so the redeem opens whichever the account needs in its one transaction.
  const pendingSecret = generateExternalToken(deps.randomBytes);
  const recovery = mintSessionMaterial({ now: deps.now(), randomBytes: deps.randomBytes });
  recovery.expiresAt = new Date(deps.now().getTime() + RECOVERY_SESSION_TTL_MS);
  const row = await deps.redeemMagicAccessTokenAtomic({
    tokenDigest: counted.tokenDigest,
    browserChallengeDigest,
    sessionDigest: session.sessionDigest,
    csrfDigest: session.csrfDigest,
    sessionExpiresAt: session.expiresAt,
    timeZone: input.timeZone ?? null,
    emailScheme: input.emailScheme ?? null,
    themeChoice: input.themeChoice ?? null,
    pendingDigest: digestSecret(pendingSecret),
    formNonce: input.formNonce ?? null,
    recoverySessionDigest: recovery.sessionDigest,
    recoveryCsrfDigest: recovery.csrfDigest,
    recordBrowser: (tx, signIn) => recordBrowserSignIn(tx, { ...signIn, browser: input.browser }),
  });
  // The token was used, replaced or expired between the count and the redeem.
  if (!row) return { ok: false, stage: "link_gone" };
  if (row.kind === "second_step") return { ok: true, kind: "second_step", tenantId: row.tenantId, pendingSecret };
  if (row.kind === "recovery") return { ok: true, kind: "recovery", tenantId: row.tenantId, recovery };
  return { ok: true, kind: "sign_in", session: { ...row, ...session } };
}
