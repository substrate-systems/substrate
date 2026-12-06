import { EXOMEM_THEME_CHOICES, type ExomemThemeChoice } from "@/lib/exomem/theme";
import { z } from "zod";
import { after, NextResponse } from "next/server";
import { EXOMEM_EMAIL_SCHEMES, type ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import { requestStart, type StartAddressBudget } from "./access";
import { dispatchMagicLinkDelivery } from "./access-delivery";
import type { CookieMove } from "./cookie-path-move";
import { executeExomemSql } from "./db";
import { buildOperationalEvent, emitOperationalEvent } from "./observability";
import { EXOMEM_RATE_LIMITS, hashRateLimitKey } from "./rate-limit";
import { cookieValue, applyMagicLinkChallengeCookie, mintMagicLinkChallenge } from "./sessions";
import {
  ACCESS_RECOVERY_COOKIE,
  API_PREFIX,
  apiPrefixOf,
  renamedValue,
  setRenamedCookie,
} from "./renamed-cookies";
import { canonicalNetworkAddress, clientAddressKey } from "./rate-limit";
import { signInDeviceCookieFromRequest } from "./sign-in-device";
import {
  decryptSecret,
  encryptSecret,
  generateExternalToken,
  tokenDigest,
  type SecretEnvelope,
} from "./security";

const Receipt = z
  .object({
    purpose: z.literal("access_recovery"),
    version: z.literal(1),
    email: z.string().max(254),
    timeZone: z.string().max(128).nullable(),
    // Optional: a receipt minted before the scheme travelled has none.
    emailScheme: z.enum(EXOMEM_EMAIL_SCHEMES).nullable().optional(),
    themeChoice: z.enum(EXOMEM_THEME_CHOICES).nullable().optional(),
    browserKey: z.string().length(43),
    expiresAt: z.iso.datetime(),
    // A SHA-256 digest has this fixed hexadecimal field format.
    challengeDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
// The receipt's configured lifetime cannot exceed one day.
const MAX_RECOVERY_TTL_SECONDS = 24 * 60 * 60;
export type AccessRecoveryReceipt = z.infer<typeof Receipt>;

export function readAccessRecoveryReceipt(
  request: Request,
  now = new Date()
): AccessRecoveryReceipt | null {
  return accessRecoveryReceiptFrom(
    renamedValue(ACCESS_RECOVERY_COOKIE, (name) => cookieValue(request, name)),
    now
  );
}

function accessRecoveryReceiptFrom(raw: string | null, now: Date): AccessRecoveryReceipt | null {
  if (!raw || raw.length > 2048) return null;
  try {
    const envelope = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as SecretEnvelope;
    const receipt = Receipt.parse(JSON.parse(decryptSecret(envelope).reveal()));
    const remaining = Date.parse(receipt.expiresAt) - now.getTime();
    return remaining > 0 &&
      remaining <= MAX_RECOVERY_TTL_SECONDS * 1000 &&
      tokenDigest(receipt.browserKey)
      ? receipt
      : null;
  } catch {
    return null;
  }
}

/**
 * The opaque receipt names this browser for the start route's browser limit and holds the
 * challenge of its newest email, which a limited request keeps. It authenticates nothing.
 */
export function mintAccessRecoveryReceipt(
  input: {
    email: string;
    timeZone: string | null;
    emailScheme: ExomemEmailScheme | null;
    themeChoice?: ExomemThemeChoice | null;
    challengeDigest: Buffer;
    prior: AccessRecoveryReceipt | null;
  },
  now = new Date()
) {
  const ttl = z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_RECOVERY_TTL_SECONDS)
    .parse(process.env.EXOMEM_ACCESS_RECOVERY_TTL_SECONDS ?? 3600);
  const receipt: AccessRecoveryReceipt = {
    purpose: "access_recovery",
    version: 1,
    email: input.email.trim().length <= 254 ? input.email.trim() : "",
    timeZone: input.timeZone,
    emailScheme: input.emailScheme,
    themeChoice: input.themeChoice,
    browserKey: input.prior?.browserKey ?? generateExternalToken(),
    challengeDigest: input.challengeDigest.toString("hex"),
    expiresAt: new Date(now.getTime() + ttl * 1000).toISOString(),
  };
  return {
    receipt,
    token: Buffer.from(JSON.stringify(encryptSecret(JSON.stringify(receipt)))).toString(
      "base64url"
    ),
    // The cookie lasts as long as the receipt it carries.
    ttl: Math.max(1, Math.ceil((Date.parse(receipt.expiresAt) - now.getTime()) / 1000)),
  };
}

function applyAccessRecoveryCookie(
  response: NextResponse,
  material: ReturnType<typeof mintAccessRecoveryReceipt>,
  request: Request
) {
  setRenamedCookie(
    response,
    ACCESS_RECOVERY_COOKIE,
    material.token,
    {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax",
      path: `${apiPrefixOf(request)}/access`,
      expires: new Date(material.receipt.expiresAt),
      maxAge: material.ttl,
    },
    `${API_PREFIX.legacy}/access`
  );
}

/** Moves a receipt cookie set under the former prefix; it lasts as long as its receipt. */
export const ACCESS_RECOVERY_COOKIE_MOVE: CookieMove = {
  renamed: ACCESS_RECOVERY_COOKIE,
  legacyPath: `${API_PREFIX.legacy}/access`,
  next(value) {
    const now = new Date();
    const receipt = accessRecoveryReceiptFrom(value, now);
    if (!receipt) return null;
    return {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax",
      path: `${API_PREFIX.name}/access`,
      expires: new Date(receipt.expiresAt),
      maxAge: Math.max(1, Math.ceil((Date.parse(receipt.expiresAt) - now.getTime()) / 1000)),
    };
  },
};

/**
 * The wait that the browser and network buckets impose, which every request
 * from this browser meets whatever address it names. The address bucket is
 * read separately, and only once the request was refused by it.
 */
export async function accessStartRetryAfterSeconds(
  browserKey: string,
  networkKey: string
): Promise<number> {
  const browser = EXOMEM_RATE_LIMITS.startBrowser;
  const ip = EXOMEM_RATE_LIMITS.startIp;
  const { rows } = await executeExomemSql`
    SELECT COALESCE(MAX(GREATEST(0, CEIL(EXTRACT(EPOCH FROM
      (window_started_at + window_seconds * interval '1 second' - now()))))), 0)::int AS seconds
    FROM (
      SELECT window_started_at, ${browser.windowSeconds}::int AS window_seconds
      FROM exomem_rate_limit_buckets
      WHERE scope = ${browser.scope} AND key_digest = ${hashRateLimitKey(browser, browserKey)} AND admitted_count >= ${browser.limit}
      UNION ALL
      SELECT window_started_at, ${ip.windowSeconds}::int AS window_seconds
      FROM exomem_rate_limit_buckets
      WHERE scope = ${ip.scope} AND key_digest = ${hashRateLimitKey(ip, networkKey)} AND admitted_count >= ${ip.limit}
    ) AS common_limits
  `;
  return Number(rows[0].seconds);
}

/**
 * Seconds until the per-address bucket that refused the request (the address's, or a known
 * browser's own) admits another. Read only for a request that this bucket refused, so the wait
 * shows what the person was told, and never for a request that succeeded.
 */
async function addressStartRetryAfterSeconds([rule, key]: StartAddressBudget): Promise<number> {
  const { rows } = await executeExomemSql`
    SELECT COALESCE(MAX(GREATEST(0, CEIL(EXTRACT(EPOCH FROM
      (window_started_at + ${rule.windowSeconds}::int * interval '1 second' - now()))))), 0)::int AS seconds
    FROM exomem_rate_limit_buckets
    WHERE scope = ${rule.scope}
      AND key_digest = ${hashRateLimitKey(rule, key)}
      AND admitted_count >= ${rule.limit}
  `;
  return Number(rows[0].seconds);
}

/**
 * The start route's public answer. Its status, body keys and time floor are the
 * same for every address; only a limit changes what it says, and every limit is
 * taken before any branch that reads account state: the network, browser and
 * per-address limits. A refused request says which limit refused it
 * (`limitedBy`) and the wait, and sent nothing.
 */
export async function uniformAccessStartResponse(
  request: Request,
  input: {
    email: string;
    timeZone: string | null;
    emailScheme: ExomemEmailScheme | null;
    themeChoice?: ExomemThemeChoice | null;
    requestId: string;
  }
) {
  const prior = readAccessRecoveryReceipt(request);
  const challenge = mintMagicLinkChallenge();
  let recovery = mintAccessRecoveryReceipt({
    email: input.email,
    timeZone: input.timeZone,
    emailScheme: input.emailScheme,
    themeChoice: input.themeChoice,
    challengeDigest: challenge.challengeDigest,
    prior,
  });
  const address = clientAddressKey(request);
  const networkKey = address ? canonicalNetworkAddress(address) : "unavailable";
  // A limited request must not invalidate the code that is already in the browser's email: it
  // keeps the earlier receipt, and the response sets no challenge cookie (below).
  const keepPriorReceipt = (earlier: AccessRecoveryReceipt) => {
    recovery = mintAccessRecoveryReceipt({
      email: earlier.email,
      timeZone: earlier.timeZone,
      emailScheme: earlier.emailScheme ?? null,
      themeChoice: earlier.themeChoice ?? null,
      challengeDigest: Buffer.from(earlier.challengeDigest, "hex"),
      prior: earlier,
    });
  };
  const requestedEmail = recovery.receipt.email;
  const started = await requestStart({
    email: requestedEmail,
    timeZone: recovery.receipt.timeZone,
    emailScheme: recovery.receipt.emailScheme ?? null,
    themeChoice: recovery.receipt.themeChoice ?? null,
    browserChallengeDigest: challenge.challengeDigest,
    browserKey: recovery.receipt.browserKey,
    deviceCookie: signInDeviceCookieFromRequest(request),
    networkKey,
    requestId: input.requestId,
  });
  if (started.deliveryId) scheduleMagicLinkDelivery(started.deliveryId, input.requestId);
  const limitedBy = started.limitedBy ?? null;
  // Only now is the refusing limit known; no email carries this request's challenge.
  if (limitedBy && prior) keepPriorReceipt(prior);
  const commonRetryAfterSeconds = await accessStartRetryAfterSeconds(
    recovery.receipt.browserKey,
    networkKey
  );
  // The browser and network waits come from the common buckets; the address bucket adds its own.
  const retryAfterSeconds =
    limitedBy === "address" && started.addressBudget
      ? Math.max(
          commonRetryAfterSeconds,
          await addressStartRetryAfterSeconds(started.addressBudget)
        )
      : commonRetryAfterSeconds;
  const response = NextResponse.json(
    {
      success: true,
      status: "if_eligible_email_sent",
      retryAfterSeconds,
      // Which limit refused this request, or null when it was not refused. `retryLimited` repeats it for a page loaded before this key existed.
      limitedBy,
      retryLimited: limitedBy !== null,
      requestId: input.requestId,
    },
    { status: 202, headers: { "cache-control": "no-store" } }
  );
  // The challenge cookie's path is the code route's, so this route never receives it: a limited
  // request, which sent no email, leaves the browser's cookie, and the code it answers, alone.
  // The body already names the limit, so the missing cookie tells nothing more.
  if (!limitedBy) applyMagicLinkChallengeCookie(response, challenge, request);
  applyAccessRecoveryCookie(response, recovery, request);
  return response;
}

/** The row is durable before registration; cron recovers a failed hook or invocation. */
function scheduleMagicLinkDelivery(deliveryId: string, requestId: string): void {
  try {
    after(async () => {
      try {
        // The dispatch logs what became of the link, under the request's id.
        await dispatchMagicLinkDelivery(deliveryId, undefined, requestId);
      } catch {
        emitOperationalEvent(
          buildOperationalEvent({
            event: "access.magic_link.delivery_failed",
            outcome: "failed",
            errorCode: "INTERNAL_ERROR",
            requestId,
          })
        );
      }
    });
  } catch {
    emitOperationalEvent(
      buildOperationalEvent({
        event: "access.magic_link.delivery_failed",
        outcome: "failed",
        errorCode: "NOTIFICATION_NOT_SCHEDULED",
        requestId,
      })
    );
  }
}
