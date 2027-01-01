/**
 * The browsers that signed an owner in, and the email that a new one sends (the OpenSpec change
 * `email-owner-on-new-browser`).
 *
 * A browser holds a random token in a cookie that outlives sign-out. The account keeps a digest of
 * it, so the next sign-in finds the browser on record. The token is no credential: it signs nobody
 * in, and no check or limit reads it. A caller who sends a token of their own choice gains nothing,
 * because it is recorded only by their own sign-in, and that sign-in sends the email.
 */

import { createHash, randomUUID } from "node:crypto";
import type { NextResponse } from "next/server";
import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import { browserName } from "./browser-name";
import type { ExomemSql } from "./db";
import { enqueueExomemEmail } from "./email-outbox";
import { emitAccessEvent } from "./http";
import { RECORDED_BROWSER_COOKIE } from "./renamed-cookies";
import { generateExternalToken } from "./security";
import { cookieValue } from "./sessions";
import { signInDeviceCookieFromRequest, signInDeviceIssuedAt } from "./sign-in-device";

/** The longest that Chromium keeps a cookie. Each sign-in renews the cookie and the row. */
export const RECORDED_BROWSER_DAYS = 400;
export const MAX_RECORDED_BROWSERS = 50;
/** How many of these emails one account may cause at one address in any 24 hours. */
export const NEW_BROWSER_EMAIL_LIMIT = 3;

const DAY_MS = 24 * 60 * 60 * 1000;
const EMAIL_EXPIRY_MS = 7 * DAY_MS;
const LABEL = "exomem-recorded-browser:v1\0";
// 32 random bytes in base64url. Anything else counts as no cookie.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** What a sign-in knows about the browser it happens in. */
export type SigningInBrowser = {
  /** The token that the browser holds, or a new one for a browser without it. */
  token: string;
  userAgent: string | null;
  /** The sign-in device cookie (`sign-in-device.ts`), when the browser sent one. */
  deviceCookie: string | null;
};

// The sign-in records the token and its answer sets it, so one request has one browser.
const browsers = new WeakMap<Request, SigningInBrowser>();

export function signingInBrowser(request: Request): SigningInBrowser {
  const read = browsers.get(request);
  if (read) return read;
  const held = cookieValue(request, RECORDED_BROWSER_COOKIE.name);
  const browser = {
    token: held && TOKEN_SHAPE.test(held) ? held : generateExternalToken(),
    userAgent: request.headers.get("user-agent"),
    deviceCookie: signInDeviceCookieFromRequest(request),
  };
  browsers.set(request, browser);
  return browser;
}

/** Gives the browser its token, or renews it, in the answer to a sign-in. No sign-out clears it. */
export function applyRecordedBrowserCookie(response: NextResponse, request: Request): void {
  response.cookies.set(RECORDED_BROWSER_COOKIE.name, signingInBrowser(request).token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: RECORDED_BROWSER_DAYS * 24 * 60 * 60,
  });
}

/** Binds the token to the account, so the rows of two accounts that share a browser differ. */
function browserDigest(tenantId: string, token: string): Buffer {
  return createHash("sha256").update(LABEL).update(tenantId).update("\0").update(token).digest();
}

type BrowserSignIn = {
  tenantId: string;
  browser: SigningInBrowser;
  /** The sign-in opens the account or admits it by invitation, so it sends no email. */
  admission?: true;
  /** The account's time zone from before the sign-in, where the sign-in overwrites it. */
  timeZoneBefore?: string | null;
};

/**
 * Records the browser of an owner sign-in and queues the email for a new one. It runs in the
 * transaction that inserts the session, under the account's row lock. So a crash cannot lose the
 * warning, and two sign-ins at once count the limit one after the other.
 *
 * An error here never fails the sign-in: it rolls back to the savepoint and logs an event without
 * content. The browser stays unrecorded, so its next sign-in sends the email.
 */
export async function recordBrowserSignIn(tx: ExomemSql, signIn: BrowserSignIn): Promise<void> {
  await tx`SAVEPOINT exomem_recorded_browser`;
  try {
    await recordBrowser(tx, signIn);
    await tx`RELEASE SAVEPOINT exomem_recorded_browser`;
  } catch {
    await tx`ROLLBACK TO SAVEPOINT exomem_recorded_browser`;
    emitAccessEvent({
      event: "access.recorded_browser.failed",
      outcome: "failed",
      tenantId: signIn.tenantId,
      errorCode: "INTERNAL_ERROR",
    });
  }
}

type BrowserAccount = {
  email: string;
  time_zone: string | null;
  email_scheme: ExomemEmailScheme | null;
  theme_choice: ExomemThemeChoice | null;
  reviewer: boolean;
  signed_in_before_release: boolean;
};

async function recordBrowser(tx: ExomemSql, signIn: BrowserSignIn): Promise<void> {
  const { tenantId, browser } = signIn;
  const digest = browserDigest(tenantId, browser.token);
  const renewed = await tx`
    /* exomem:renew-recorded-browser */
    UPDATE exomem_recorded_browsers SET last_signed_in_at = now()
    WHERE tenant_id = ${tenantId}::uuid AND browser_digest = ${digest}
    RETURNING 1
  `;
  if (renewed.rows.length > 0) return;

  const issuedAt = signInDeviceIssuedAt(browser.deviceCookie, tenantId);
  const read = await tx`
    /* exomem:new-browser-account */
    SELECT owner.email::text AS email, tenant.time_zone, tenant.email_scheme, tenant.theme_choice,
           tenant.marketplace_reviewer_purpose AS reviewer,
           COALESCE(${issuedAt?.toISOString() ?? null}::timestamptz < tenant.device_cookie_counts_until, false)
             AS signed_in_before_release
    FROM exomem_tenants AS tenant
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id
    WHERE tenant.id = ${tenantId}::uuid
  `;
  const account = read.rows[0] as BrowserAccount | undefined;
  if (!account || account.reviewer) return;

  // Makes room for this one: the browsers that signed in longest ago go first.
  await tx`
    /* exomem:trim-recorded-browsers */
    DELETE FROM exomem_recorded_browsers
    WHERE tenant_id = ${tenantId}::uuid AND browser_digest IN (
      SELECT browser_digest FROM exomem_recorded_browsers
      WHERE tenant_id = ${tenantId}::uuid
      ORDER BY last_signed_in_at DESC
      OFFSET ${MAX_RECORDED_BROWSERS - 1}
    )
  `;
  await tx`
    /* exomem:record-browser */
    INSERT INTO exomem_recorded_browsers (tenant_id, browser_digest) VALUES (${tenantId}::uuid, ${digest})
  `;
  if (signIn.admission || account.signed_in_before_release) return;
  await queueNewBrowserEmail(tx, {
    tenantId,
    account,
    browser: browserName(browser.userAgent),
    timeZone: signIn.timeZoneBefore !== undefined ? signIn.timeZoneBefore : account.time_zone,
  });
}

/** One of the account's new-browser emails at this address, newest first. */
export type RecentNewBrowserEmail = { id: string; dueAt: Date; waits: boolean };

/**
 * When the email about a new browser goes out, given the emails of the last 24 hours that wait, are
 * under way or were sent, newest first. Below the limit it goes at once. Then one further email
 * waits until the limit allows it, and it speaks for every other new browser until then.
 */
export function newBrowserEmailTurn(
  recent: readonly RecentNewBrowserEmail[]
): { send: "now" } | { send: "covered" } | { send: "later"; notBefore: Date; pause: string } {
  if (recent.some((email) => email.waits)) return { send: "covered" };
  const oldest = recent[NEW_BROWSER_EMAIL_LIMIT - 1];
  if (!oldest) return { send: "now" };
  // A millisecond more: the database counts in microseconds, and a `Date` drops them.
  return {
    send: "later",
    notBefore: new Date(oldest.dueAt.getTime() + DAY_MS + 1),
    pause: oldest.id,
  };
}

async function queueNewBrowserEmail(
  tx: ExomemSql,
  input: {
    tenantId: string;
    account: BrowserAccount;
    browser: string | null;
    timeZone: string | null;
  }
): Promise<void> {
  const { tenantId, account } = input;
  // `clock_timestamp()`, not `now()`: this transaction may have begun before the one that it waited
  // for, whose email would then seem to lie ahead and to cover this browser. A failed, expired or
  // cancelled email reached nobody, so it does not count.
  const { rows } = await tx`
    /* exomem:recent-new-browser-emails */
    SELECT id, due_at, due_at > clock_timestamp() AS waits
    FROM exomem_email_outbox
    WHERE tenant_id = ${tenantId}::uuid AND recipient = ${account.email}::citext
      AND kind = 'new_browser_sign_in' AND state IN ('pending', 'leased', 'sent')
      AND due_at > clock_timestamp() - ${DAY_MS} * interval '1 millisecond'
    ORDER BY due_at DESC
    LIMIT ${NEW_BROWSER_EMAIL_LIMIT + 1}
  `;
  const turn = newBrowserEmailTurn(
    (rows as { id: string; due_at: Date; waits: boolean }[]).map((row) => ({
      id: row.id,
      dueAt: row.due_at,
      waits: row.waits,
    }))
  );
  if (turn.send === "covered") return;
  const later = turn.send === "later" ? turn : null;
  const at = new Date();
  await enqueueExomemEmail(tx, {
    kind: "new_browser_sign_in",
    // The email that began the pause belongs to one account and one address, so the key does too.
    dedupeKey: `new_browser_sign_in:${later ? `after:${later.pause}` : randomUUID()}`,
    tenantId,
    // No `addressee` in the outbox's entry: a later change of the address cannot move the warning.
    recipient: account.email,
    recipientTimeZone: input.timeZone,
    recipientEmailScheme: account.email_scheme,
    recipientThemeChoice: account.theme_choice,
    ...(later && { notBefore: later.notBefore }),
    expiresAt: new Date((later?.notBefore ?? at).getTime() + EMAIL_EXPIRY_MS),
    payload: {
      version: 1,
      tenantId,
      browser: input.browser,
      at: at.toISOString(),
      further: later !== null,
    },
  });
}

/**
 * Forgets every recorded browser of the account except the one that asks, which keeps its row when
 * it has one. After this, a sign-in device cookie from before the release proves nothing either.
 * The caller holds the account's row lock.
 */
export async function forgetOtherBrowsers(
  tx: ExomemSql,
  tenantId: string,
  asking: Pick<SigningInBrowser, "token">
): Promise<void> {
  await tx`
    /* exomem:forget-other-browsers */
    DELETE FROM exomem_recorded_browsers
    WHERE tenant_id = ${tenantId}::uuid AND browser_digest <> ${browserDigest(tenantId, asking.token)}
  `;
  await tx`
    /* exomem:end-device-cookie-proof */
    UPDATE exomem_tenants SET device_cookie_counts_until = NULL
    WHERE id = ${tenantId}::uuid AND device_cookie_counts_until IS NOT NULL
  `;
}
