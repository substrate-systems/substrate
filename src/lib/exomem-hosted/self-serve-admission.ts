/**
 * Self-serve admission for "Start with your email": a person who owns no
 * Exomem gets a start link while Cloud has a free slot and nobody is waiting,
 * and a waitlist place otherwise. Waiting people are promoted first come,
 * first served when a slot frees. Every decision enqueues its email in the
 * transaction that records it, so the page response never depends on the
 * outcome, and every one queues exactly one.
 */

import { type ExomemThemeChoice } from "@/lib/exomem/theme";

import { createHash } from "node:crypto";
import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import { cloudAdmissionAllows, lockCloudCapacity } from "./cloud-capacity";
import { executeExomemSql, takeRateLimit, withExomemTransaction, type ExomemSql } from "./db";
import { OWNER_SIGN_IN_TTL_MS } from "@/lib/exomem/access-limits";
import {
  enqueueExomemEmail,
  invitationWaitingDedupePrefix,
  type InviteCodePayload,
} from "./email-outbox";
import { healthCanaryAddress } from "./health-canary";
import { buildOperationalEvent, emitOperationalEvent } from "./observability";
import { EXOMEM_RATE_LIMITS, takeExomemRateLimit, type ExomemRateLimitRule } from "./rate-limit";
import { generateExternalToken, tokenDigest, type RandomBytesSource } from "./security";

/**
 * `EXOMEM_SELF_SERVE_ADMISSION`:
 * - `waitlist` (the default): everybody new is queued.
 * - `open`: a free slot admits, otherwise the person is queued, and a freed
 *   slot promotes the oldest waiting person.
 */
export type SelfServeAdmissionMode = "waitlist" | "open";

/**
 * An unknown value reads as `waitlist`: the person gets feedback without
 * a typo opening admission.
 */
export function selfServeAdmissionMode(
  value: string | undefined = process.env.EXOMEM_SELF_SERVE_ADMISSION
): SelfServeAdmissionMode {
  return value === "open" ? "open" : "waitlist";
}

/**
 * `EXOMEM_SELF_SERVE_ADMISSIONS_PER_HOUR`: how many start links `open` mode
 * hands out an hour, to newcomers and promoted waiting people together. An
 * unset value, or one that is not a positive whole number, reads as the
 * default in rate-limit.ts; a larger value than the cap below reads as the cap.
 */
function selfServeAdmissionPace(
  value: string | undefined = process.env.EXOMEM_SELF_SERVE_ADMISSIONS_PER_HOUR
): ExomemRateLimitRule {
  const rule = EXOMEM_RATE_LIMITS.selfServeAdmission;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1) return rule;
  // The bucket's admitted_count is a PostgreSQL integer; a larger limit fails every take.
  return { ...rule, limit: Math.min(limit, 2_147_483_647) };
}

// The pace counts admissions, not people: every address shares one bucket,
// because one person can type any number of addresses.
const SELF_SERVE_PACE_KEY = "everybody";

/**
 * Takes one admission from the self-serve pace, in the admission's own
 * transaction under the capacity lock, so an admission that rolls back takes
 * nothing. It stops one person from holding Cloud slots with many addresses.
 * When it fires wrongly, a real person waits in the queue for a later
 * promotion, and nothing else is lost.
 */
async function takeSelfServeAdmission(tx: ExomemSql): Promise<boolean> {
  const allowed = await takeExomemRateLimit(selfServeAdmissionPace(), SELF_SERVE_PACE_KEY, {
    take: (input) => takeRateLimit(input, tx),
  });
  if (!allowed) {
    emitOperationalEvent(
      buildOperationalEvent({
        event: "access.start.admission_paced",
        outcome: "denied",
        errorCode: "RATE_LIMITED",
      })
    );
  }
  return allowed;
}

/**
 * Shorter than an operator invitation's 30-day ceiling: an outstanding start
 * link holds a Cloud slot, so an abandoned start must return it within two
 * days rather than a month.
 */
const START_LINK_TTL_MS = 48 * 60 * 60 * 1000;
// A waitlist confirmation that cannot be delivered within a day is stale: the
// person has asked again by then.
const WAITLIST_EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
// A person who asks again gets one reply per entry or invitation in this window,
// so a repeated request cannot make us mail the same address over and over.
export const REPEAT_REPLY_WINDOW_MS = 15 * 60 * 1000;

function repeatReplyWindow(): number {
  return Math.floor(Date.now() / REPEAT_REPLY_WINDOW_MS);
}

// `created_by_principal_digest` is NOT NULL because operator invites are
// attributable. Nobody authorised a self-serve invite, so it carries a fixed
// sentinel rather than a made-up operator identity.
const SELF_SERVE_PRINCIPAL_DIGEST = createHash("sha256")
  .update("exomem:self-serve-admission")
  .digest();

// What every Exomem invitation, start link or operator invite, grants.
export const EXOMEM_INVITE_CAPABILITIES = ["capture", "recall", "export"];
export const EXOMEM_INVITE_LIMITS = {
  storageBytes: 5 * 1024 * 1024 * 1024,
  uploadBytes: 90 * 1024 * 1024,
  workerCount: 0,
};

export type StartOutcome =
  | "admitted"
  | "reissued"
  | "waitlisted"
  /** The person already waits and keeps their place. */
  | "still_waiting"
  /** An operator invitation to the address is open; this browser gets a code for it by email, or the window's email stands. */
  | "invitation_waiting";

/** `emailId` is the outbox row this request queued; `null` when its dedupe key already existed. */
export type StartResult = { outcome: StartOutcome; emailId: string | null };

type StartLinkMaterial = { token: string; digest: Buffer };

function mintStartLink(randomBytes?: RandomBytesSource): StartLinkMaterial {
  const token = generateExternalToken(randomBytes);
  const digest = tokenDigest(token);
  if (!digest) throw new Error("start link token has no digest");
  return { token, digest };
}

/**
 * Gives one start request its own code for an invitation: a new credential whose digest the code
 * is derived from, bound to the browser that asked, with its own tries, and dead when that
 * browser's challenge ends. The invitation's own token is untouched, so the link in an operator's
 * invitation email keeps working whoever asks to start for the address. Returns the code's id and
 * deadline, which the email carries.
 */
async function issueInviteCode(
  tx: ExomemSql,
  inviteId: string,
  browser: { challengeDigest: Buffer; startBrowserDigest: Buffer | null },
  randomBytes?: RandomBytesSource
): Promise<{ codeId: string; expiresAt: Date }> {
  const digest = tokenDigest(generateExternalToken(randomBytes));
  if (!digest) throw new Error("invite code token has no digest");
  const { rows } = await tx`
    /* exomem:issue-invite-code */
    WITH code AS (
      INSERT INTO exomem_invite_codes (
        invite_id, token_digest, browser_challenge_digest, start_browser_digest, expires_at
      )
      VALUES (
        ${inviteId}::uuid,
        ${digest},
        ${browser.challengeDigest},
        ${browser.startBrowserDigest}::bytea,
        now() + ${OWNER_SIGN_IN_TTL_MS / 1000} * interval '1 second'
      )
      RETURNING id, expires_at
    ), bound AS (
      INSERT INTO exomem_invite_code_browsers (code_id, browser_challenge_digest)
      SELECT id, ${browser.challengeDigest} FROM code
    )
    SELECT id, expires_at FROM code
  `;
  const row = rows[0] as { id: string; expires_at: Date | string };
  return { codeId: row.id, expiresAt: new Date(row.expires_at) };
}

/** Takes back a code whose email this request did not queue (the window's email already exists). */
async function discardInviteCode(tx: ExomemSql, codeId: string): Promise<void> {
  await tx`DELETE FROM exomem_invite_codes WHERE id = ${codeId}::uuid`;
}

/**
 * Lets the browser of the latest request use the invitation's newest live code too, when this
 * request queued no email because the window's email already went out or is queued. Each start
 * request replaces the cookie of its browser, so without this the earlier email's code would fit a
 * cookie the browser no longer holds. The code is added to this browser, not moved: a stranger's
 * repeat request never takes it from the person's own browser, and the stranger never sees the
 * code, which only the invited address receives. The tries stay shared on the code row. Its
 * deadline moves to this request's, the end of the new browser's challenge, which is the deadline
 * the page counts down: the start answer cannot carry the older deadline, as it is the same for
 * every address. The email's printed time is then earlier than the true one, by less than the
 * 15-minute window. A code lives at most two windows: the next window's request issues a new code.
 */
async function rebindInviteCode(
  tx: ExomemSql,
  inviteId: string,
  browserChallengeDigest: Buffer
): Promise<void> {
  await tx`
    /* exomem:rebind-invite-code */
    WITH newest AS (
      UPDATE exomem_invite_codes
      SET expires_at = now() + ${OWNER_SIGN_IN_TTL_MS / 1000} * interval '1 second'
      WHERE id = (
        SELECT id FROM exomem_invite_codes
        WHERE invite_id = ${inviteId}::uuid AND expires_at > now()
        ORDER BY created_at DESC
        LIMIT 1
      )
      RETURNING id
    )
    INSERT INTO exomem_invite_code_browsers (code_id, browser_challenge_digest)
    SELECT id, ${browserChallengeDigest} FROM newest
    ON CONFLICT (code_id, browser_challenge_digest) DO UPDATE SET created_at = now()
  `;
}

async function insertStartLink(
  tx: ExomemSql,
  input: {
    emailNormalized: string;
    link: StartLinkMaterial;
    /** An ISO timestamp, or the database's own text form of one. */
    expiresAt: string;
  }
): Promise<{ inviteId: string; expiresAt: string }> {
  const { rows } = await tx`
    /* exomem:insert-start-link */
    INSERT INTO exomem_invites (
      token_digest, email_normalized, entitlement_source, entitlement_capabilities,
      entitlement_limits, marketplace_reviewer_purpose, created_by_principal_digest,
      expires_at, self_serve, recipient_time_zone
    ) VALUES (
      ${input.link.digest},
      ${input.emailNormalized},
      'paddle',
      ${JSON.stringify(EXOMEM_INVITE_CAPABILITIES)}::jsonb,
      ${JSON.stringify(EXOMEM_INVITE_LIMITS)}::jsonb,
      false,
      ${SELF_SERVE_PRINCIPAL_DIGEST},
      ${input.expiresAt}::timestamptz,
      true,
      -- A start request uses its browser zone for delivery, never as a stored preference.
      NULL
    )
    RETURNING id, expires_at
  `;
  const row = rows[0] as { id: string; expires_at: Date | string } | undefined;
  if (!row) throw new Error("start link insert returned no row");
  return {
    inviteId: row.id,
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

/** A waiting person's place opened: the email carries the start link, as no browser is waiting. */
async function enqueuePlaceOpenedEmail(
  tx: ExomemSql,
  input: {
    emailNormalized: string;
    timeZone: string | null;
    emailScheme: ExomemEmailScheme | null;
    themeChoice?: ExomemThemeChoice | null;
    link: StartLinkMaterial;
    invite: { inviteId: string; expiresAt: string };
  }
): Promise<string | null> {
  return enqueueExomemEmail(tx, {
    kind: "place_opened",
    dedupeKey: `start:${input.invite.inviteId}`,
    recipient: input.emailNormalized,
    recipientTimeZone: input.timeZone,
    recipientEmailScheme: input.emailScheme,
    recipientThemeChoice: input.themeChoice,
    payload: {
      version: 1,
      inviteId: input.invite.inviteId,
      token: input.link.token,
      expiresAt: input.invite.expiresAt,
    },
    expiresAt: new Date(input.invite.expiresAt),
  });
}

/**
 * The start email (01w) of a browser's request: the code of a new credential for the start link,
 * which only that browser can use. The email lives only as long as the code: a row still queued
 * when the browser's challenge ends is never sent.
 */
async function enqueueStartCodeEmail(
  tx: ExomemSql,
  input: {
    emailNormalized: string;
    timeZone: string | null;
    emailScheme: ExomemEmailScheme | null;
    themeChoice?: ExomemThemeChoice | null;
    invite: { inviteId: string; expiresAt: string };
    browser: { challengeDigest: Buffer; startBrowserDigest: Buffer | null };
    randomBytes?: RandomBytesSource;
  }
): Promise<string | null> {
  const code = await issueInviteCode(tx, input.invite.inviteId, input.browser, input.randomBytes);
  const payload: InviteCodePayload = {
    version: 1,
    inviteId: input.invite.inviteId,
    codeId: code.codeId,
    expiresAt: input.invite.expiresAt,
  };
  return enqueueExomemEmail(tx, {
    kind: "start",
    dedupeKey: `start:${input.invite.inviteId}`,
    recipient: input.emailNormalized,
    recipientTimeZone: input.timeZone,
    recipientEmailScheme: input.emailScheme,
    recipientThemeChoice: input.themeChoice,
    payload,
    expiresAt: code.expiresAt,
  });
}

/**
 * The address's open operator invitation (not self-serve, unused, unrevoked, unexpired), or
 * `null`. Requests for one invitation take turns under an advisory lock, so a request reads the
 * window's email and newest code that an earlier request queued: a row lock cannot cover a row
 * that is not committed yet. Nothing here writes the invitation, so settlement never waits on it.
 */
async function openInvitation(
  tx: ExomemSql,
  email: string
): Promise<{ id: string; expires_at: Date | string } | null> {
  const candidate = await tx`
    /* exomem:start-open-invitation */
    SELECT id, expires_at
    FROM exomem_invites
    WHERE email_normalized = ${email}
      AND NOT self_serve
      AND consumed_at IS NULL
      AND revoked_at IS NULL
      AND expires_at > now()
    ORDER BY created_at DESC
    LIMIT 1
  `;
  const invite = candidate.rows[0] as { id: string; expires_at: Date | string } | undefined;
  if (!invite) return null;
  await tx`
    /* exomem:serialize-start-requests */
    SELECT pg_advisory_xact_lock(hashtextextended('exomem-start-invitation:' || ${invite.id}::text, 0))
  `;
  return invite;
}

/**
 * The self-serve branch of a start request, for a person who owns no
 * Exomem, in one transaction. Each outcome queues one email:
 *
 * 0. An address with an open operator invitation (not self-serve, unused,
 *    unrevoked, unexpired) gets an invitation-waiting email with a code of its
 *    own for this browser, at most one per fixed 15-minute window. The
 *    invitation's own token is never replaced, so the link in the operator's
 *    invitation email keeps working: a stranger who submits the address gets
 *    a code for their own browser, sent only to the invited address. This
 *    comes first, before the capacity lock: the invitation keeps its expiry,
 *    kind, entitlement and place in capacity, so it reads no capacity and
 *    makes no start link and no waitlist place.
 *
 * The rest runs under the Cloud capacity lock:
 *
 * 1. A person who still holds an unused, unexpired start link gets a fresh
 *    one too, with the same expiry, and its email carries a code for this
 *    browser. They were admitted before anybody now waiting, and keeping the
 *    expiry stops a repeat request from holding a slot forever. Their earlier
 *    links stay valid, and using any one of them revokes the rest
 *    (cloud-admission.ts).
 * 2. In `open` mode, a free slot admits them, but only while nobody is
 *    waiting, so a newcomer never overtakes the queue, and only while the
 *    self-serve pace has room.
 * 3. Otherwise they are queued. A person already waiting keeps their place,
 *    so asking again never costs them it, and is told so, at most once per
 *    15 minutes. A person whose earlier start link lapsed unused goes to the
 *    back, because they already had a turn.
 */
export async function startSelfServeAtomic(input: {
  emailNormalized: string;
  timeZone: string | null;
  /** Absent is unknown: the emails are dark. */
  emailScheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
  /** The browser that asked for the email. The start and invitation emails carry a code for it. */
  browserChallengeDigest: Buffer;
  /** The SHA-256 of that browser's key, which outlives its challenges, or null. */
  startBrowserDigest?: Buffer | null;
  mode: "waitlist" | "open";
  randomBytes?: RandomBytesSource;
}): Promise<StartResult> {
  const link = mintStartLink(input.randomBytes);
  const browserChallengeDigest = input.browserChallengeDigest;
  const browser = {
    challengeDigest: browserChallengeDigest,
    startBrowserDigest: input.startBrowserDigest ?? null,
  };
  const emailScheme = input.emailScheme ?? null;
  const themeChoice = input.themeChoice ?? "auto";
  // The health canary never holds a Cloud place, whatever the mode and however it asks: it is
  // configuration for a proof, and an address nobody owns must not be handed a slot or a link.
  const isCanary = input.emailNormalized === healthCanaryAddress();
  return withExomemTransaction(async (tx) => {
    const open = await openInvitation(tx, input.emailNormalized);
    if (open) {
      const code = await issueInviteCode(tx, open.id, browser, input.randomBytes);
      const payload: InviteCodePayload = {
        version: 1,
        inviteId: open.id,
        codeId: code.codeId,
        expiresAt: new Date(open.expires_at).toISOString(),
      };
      const emailId = await enqueueExomemEmail(tx, {
        kind: "invitation_waiting",
        dedupeKey: `${invitationWaitingDedupePrefix(open.id)}${repeatReplyWindow()}`,
        recipient: input.emailNormalized,
        recipientTimeZone: input.timeZone,
        recipientEmailScheme: emailScheme,
        recipientThemeChoice: themeChoice,
        payload,
        expiresAt: code.expiresAt,
      });
      // A repeat inside the window queued nothing: the window's email and its code stand, and
      // this request's browser may use that code too.
      if (!emailId) {
        await discardInviteCode(tx, code.codeId);
        await rebindInviteCode(tx, open.id, browserChallengeDigest);
      }
      return { outcome: "invitation_waiting", emailId };
    }

    await lockCloudCapacity(tx);

    const outstanding = await tx`
      /* exomem:start-outstanding-link */
      SELECT max(expires_at)::text AS expires_at,
             (array_agg(recipient_time_zone ORDER BY created_at)
               FILTER (WHERE recipient_time_zone IS NOT NULL))[1] AS recipient_time_zone
      FROM exomem_invites
      WHERE email_normalized = ${input.emailNormalized}
        AND self_serve
        AND consumed_at IS NULL
        AND revoked_at IS NULL
        AND expires_at > now()
      HAVING count(*) > 0
    `;
    const held = isCanary
      ? undefined
      : (outstanding.rows[0] as
          | { expires_at: string; recipient_time_zone: string | null }
          | undefined);
    if (held) {
      // A stored zone came from an earlier request and is kept: this request
      // is unauthenticated and must not change it.
      const timeZone = held.recipient_time_zone ?? input.timeZone;
      const invite = await insertStartLink(tx, {
        emailNormalized: input.emailNormalized,
        link,
        // The database's own text: a JavaScript Date would drop microseconds.
        expiresAt: held.expires_at,
      });
      return {
        outcome: "reissued",
        emailId: await enqueueStartCodeEmail(tx, {
          emailNormalized: input.emailNormalized,
          timeZone,
          emailScheme,
          themeChoice,
          invite,
          browser,
          randomBytes: input.randomBytes,
        }),
      };
    }

    if (input.mode === "open" && !isCanary) {
      const fits = await cloudAdmissionAllows(tx, { email: input.emailNormalized });
      // The health canary waits for good and takes no place (see health-canary.ts), so it is no queue to overtake.
      const waiting = await tx`
        /* exomem:start-anybody-waiting */
        SELECT EXISTS (
          SELECT 1 FROM exomem_waitlist_entries
          WHERE admitted_at IS NULL AND email_normalized IS DISTINCT FROM ${healthCanaryAddress()}::citext
        ) AS waiting
      `;
      if (
        fits &&
        !(waiting.rows[0] as { waiting: boolean }).waiting &&
        (await takeSelfServeAdmission(tx))
      ) {
        const invite = await insertStartLink(tx, {
          emailNormalized: input.emailNormalized,
          link,
          expiresAt: new Date(Date.now() + START_LINK_TTL_MS).toISOString(),
        });
        return {
          outcome: "admitted",
          emailId: await enqueueStartCodeEmail(tx, {
            emailNormalized: input.emailNormalized,
            timeZone: input.timeZone,
            emailScheme,
            themeChoice,
            invite,
            browser,
            randomBytes: input.randomBytes,
          }),
        };
      }
    }

    const existing = await tx`
      /* exomem:start-waitlist-entry */
      SELECT id, admitted_at, time_zone
      FROM exomem_waitlist_entries
      WHERE email_normalized = ${input.emailNormalized}
      FOR UPDATE
    `;
    const entry = existing.rows[0] as
      | { id: string; admitted_at: Date | null; time_zone: string | null }
      | undefined;
    let entryId: string;
    let alreadyWaiting = false;
    // A stored zone came from an earlier request and is kept: this request is
    // unauthenticated and must not change it.
    const timeZone = entry?.time_zone ?? input.timeZone;
    // The scheme is stored, and the latest request's wins: it changes only how
    // the email looks, and the place-opened email has no other source for it.
    if (entry && entry.admitted_at === null) {
      await tx`
        /* exomem:start-waitlist-keep-place */
        UPDATE exomem_waitlist_entries
        SET email_scheme = COALESCE(${emailScheme}, email_scheme), theme_choice = ${themeChoice}, updated_at = now()
        WHERE id = ${entry.id}::uuid
      `;
      entryId = entry.id;
      alreadyWaiting = true;
    } else {
      if (entry) {
        // Their promotion's start link was used or lapsed: a new entry, with
        // a new arrival time, puts them at the back.
        await tx`DELETE FROM exomem_waitlist_entries WHERE id = ${entry.id}::uuid`;
      }
      const inserted = await tx`
        /* exomem:start-waitlist-join */
        INSERT INTO exomem_waitlist_entries (email_normalized, time_zone, email_scheme, theme_choice)
        VALUES (${input.emailNormalized}, NULL, ${emailScheme}, ${themeChoice})
        RETURNING id
      `;
      entryId = (inserted.rows[0] as { id: string }).id;
    }
    const waitlistEmail = {
      recipient: input.emailNormalized,
      recipientTimeZone: timeZone,
      recipientEmailScheme: emailScheme,
      recipientThemeChoice: themeChoice,
      payload: { version: 1 as const, entryId },
      expiresAt: new Date(Date.now() + WAITLIST_EMAIL_TTL_MS),
    };
    // One waitlist email per entry, and one "still on the list" reply per
    // entry for each window in which they ask again.
    return alreadyWaiting
      ? {
          outcome: "still_waiting",
          emailId: await enqueueExomemEmail(tx, {
            ...waitlistEmail,
            kind: "waitlist_still_waiting",
            dedupeKey: `waitlist-still-waiting:${entryId}:${repeatReplyWindow()}`,
          }),
        }
      : {
          outcome: "waitlisted",
          emailId: await enqueueExomemEmail(tx, {
            ...waitlistEmail,
            kind: "waitlist",
            dedupeKey: `waitlist:${entryId}`,
          }),
        };
  });
}

export type WaitlistPromotionResult =
  | { status: "not_open"; promoted: null; settled: null }
  | { status: "ran"; promoted: number; settled: number };

/**
 * Promotes waiting people, oldest first, while Cloud has a free slot and the
 * self-serve pace has room. Runs only in `open` mode. Each promotion is its
 * own transaction under the capacity lock: it re-reads the headroom, takes
 * the oldest waiting entry, creates its start link, marks the entry admitted
 * and enqueues the "place opened" email, so a crash between two promotions
 * loses nothing.
 *
 * A waiting address that has since come to own an Exomem (an operator
 * invited it) needs no place. Its entry is settled, by deletion, instead of
 * being promoted into a start link that redemption would refuse. Settling
 * runs once per call, before the promotions and outside the capacity lock:
 * waitlist entries hold no Cloud slot, so the lock does not cover them.
 */
export async function promoteWaitlistedPeople(
  options: {
    maxPromotions?: number;
    mode?: SelfServeAdmissionMode;
    randomBytes?: RandomBytesSource;
  } = {}
): Promise<WaitlistPromotionResult> {
  if ((options.mode ?? selfServeAdmissionMode()) !== "open") {
    return { status: "not_open", promoted: null, settled: null };
  }
  const maxPromotions = Math.max(1, Math.min(options.maxPromotions ?? 20, 100));
  // The health canary waits for good: promoting it would hand a Cloud slot to an address nobody owns.
  const canary = healthCanaryAddress();
  const owners = await executeExomemSql`
    /* exomem:promote-settle-owners */
    DELETE FROM exomem_waitlist_entries AS entry
    USING exomem_users
    JOIN exomem_tenants AS tenant ON tenant.owner_user_id = exomem_users.id
    WHERE entry.admitted_at IS NULL
      AND exomem_users.email = entry.email_normalized
      AND exomem_users.deleted_at IS NULL
      AND tenant.status IN ('provisioning', 'active', 'suspended')
      AND tenant.deleted_at IS NULL
    RETURNING entry.id
  `;
  const settled = owners.rows.length;
  let promoted = 0;
  while (promoted < maxPromotions) {
    const link = mintStartLink(options.randomBytes);
    const admitted = await withExomemTransaction(async (tx) => {
      await lockCloudCapacity(tx);
      const oldest = await tx`
        /* exomem:promote-oldest-waiting */
        SELECT id, email_normalized::text AS email_normalized, time_zone, email_scheme, theme_choice
        FROM exomem_waitlist_entries
        WHERE admitted_at IS NULL AND email_normalized IS DISTINCT FROM ${canary}::citext
        ORDER BY created_at, id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `;
      const entry = oldest.rows[0] as
        | {
            id: string;
            email_normalized: string;
            time_zone: string | null;
            theme_choice?: ExomemThemeChoice | null;
            email_scheme: ExomemEmailScheme | null;
          }
        | undefined;
      if (!entry) return false;
      if (!(await cloudAdmissionAllows(tx, { email: entry.email_normalized }))) return false;
      if (!(await takeSelfServeAdmission(tx))) return false;
      const invite = await insertStartLink(tx, {
        emailNormalized: entry.email_normalized,
        link,
        expiresAt: new Date(Date.now() + START_LINK_TTL_MS).toISOString(),
      });
      await tx`
        /* exomem:promote-mark-admitted */
        UPDATE exomem_waitlist_entries
        SET admitted_at = now(), admitted_invite_id = ${invite.inviteId}::uuid, updated_at = now()
        WHERE id = ${entry.id}::uuid
      `;
      await enqueuePlaceOpenedEmail(tx, {
        emailNormalized: entry.email_normalized,
        timeZone: entry.time_zone,
        emailScheme: entry.email_scheme,
        themeChoice: entry.theme_choice,
        link,
        invite,
      });
      return true;
    });
    if (!admitted) break;
    promoted += 1;
  }
  return { status: "ran", promoted, settled };
}

// A person's waitlist entry and unused start links are deleted this long
// after the later of their last request and their last start link's expiry.
// They can ask again and join the back.
const SELF_SERVE_RETENTION_DAYS = 180;

export type SelfServePruneResult = { waitlistEntries: number; startLinks: number };

/**
 * Deletes, in one bounded batch, the self-serve records of people who are
 * not customers: the waitlist entry, waiting or admitted, and every start
 * link that was never used. An address that owns an Exomem keeps them;
 * account deletion removes them. Used start links and operator invitations
 * stay: they record how a customer was admitted.
 *
 * Only an entry updated, or a link expiring, before the cutoff can make its
 * address stale, so the scan starts from those rows through their indexes
 * and each run touches one batch, not every entry.
 */
export async function pruneStaleSelfServeRecords(limit = 500): Promise<SelfServePruneResult> {
  const { rows } = await executeExomemSql`
    /* exomem:prune-stale-self-serve */
    WITH cutoff AS (
      SELECT now() - (${SELF_SERVE_RETENTION_DAYS} * interval '1 day') AS at
    ),
    candidates AS (
      SELECT entry.email_normalized
      FROM exomem_waitlist_entries AS entry
      WHERE entry.updated_at < (SELECT at FROM cutoff)
      UNION ALL
      SELECT link.email_normalized
      FROM exomem_invites AS link
      WHERE link.self_serve
        AND link.consumed_at IS NULL
        AND link.expires_at < (SELECT at FROM cutoff)
    ),
    stale AS (
      SELECT DISTINCT stale_address.email_normalized
      FROM (
        SELECT candidate.email_normalized
        FROM candidates AS candidate
        WHERE NOT EXISTS (
            SELECT 1 FROM exomem_waitlist_entries AS entry
            WHERE entry.email_normalized = candidate.email_normalized
              AND entry.updated_at >= (SELECT at FROM cutoff)
          )
          AND NOT EXISTS (
            SELECT 1 FROM exomem_invites AS link
            WHERE link.email_normalized = candidate.email_normalized
              AND link.self_serve
              AND link.expires_at >= (SELECT at FROM cutoff)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM exomem_users
            JOIN exomem_tenants AS tenant ON tenant.owner_user_id = exomem_users.id
            WHERE exomem_users.email = candidate.email_normalized
              AND exomem_users.deleted_at IS NULL
              AND tenant.status IN ('provisioning', 'active', 'suspended')
              AND tenant.deleted_at IS NULL
          )
        LIMIT ${Math.max(1, Math.min(Math.floor(limit), 5_000))}
      ) AS stale_address
    ),
    -- The entry goes in the same statement as the link it may name, so the
    -- link's ON DELETE SET NULL never meets the entry's admitted-pair CHECK.
    -- The repeated cutoff test skips an entry a request updated meanwhile.
    entries AS (
      DELETE FROM exomem_waitlist_entries AS entry
      USING stale
      WHERE entry.email_normalized = stale.email_normalized
        AND entry.updated_at < (SELECT at FROM cutoff)
      RETURNING entry.id
    ),
    links AS (
      DELETE FROM exomem_invites AS link
      USING stale
      WHERE link.email_normalized = stale.email_normalized
        AND link.self_serve
        AND link.consumed_at IS NULL
        AND link.expires_at < (SELECT at FROM cutoff)
      RETURNING link.id
    )
    SELECT (SELECT count(*) FROM entries) AS entries, (SELECT count(*) FROM links) AS links
  `;
  const row = rows[0] as { entries: string; links: string };
  return { waitlistEntries: Number(row.entries), startLinks: Number(row.links) };
}
