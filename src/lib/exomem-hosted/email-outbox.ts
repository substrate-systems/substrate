/**
 * The Exomem email outbox (migration 0063).
 *
 * An email is enqueued in the same transaction as the fact it announces, under
 * a unique dedupe key, so "sent once" is a database constraint rather than a
 * hope. A request sends the rows it queued as soon as its transaction commits
 * (`dispatchQueuedEmailsSoon`), and the `exomem-access-delivery` cron drains
 * the rest, and any row that send failed. Both claim a row the same way: under
 * a lease, its kind re-checks that the fact still holds (or the row is
 * `cancelled`), and it is rendered at send time in the recipient's time zone
 * and email scheme.
 * Delivery is at least once: a worker that dies after the provider accepted
 * the email but before it recorded `sent` leaves the lease to expire, and the
 * next worker sends again.
 *
 * Each kind is one entry in `EXOMEM_EMAILS`, plus its name in the
 * `exomem_email_outbox_kind_check` constraint.
 */

import { CODE_EMAIL_MIN_LIFE_MS, SESSION_EMAIL_CHECK_MAX_TRIES } from "@/lib/exomem/access-limits";
import { HOME_YOUR_DATA_ANCHOR } from "@/lib/exomem/home-anchors";
import type { ExomemThemeChoice } from "@/lib/exomem/theme";

import { randomUUID } from "node:crypto";
import { after } from "next/server";
import { sendTransactionalEmail, type SendTransactionalEmailResult } from "@/lib/brevo";
import {
  renderExomemHoldReminderEmail,
  renderExomemInvitationWaitingEmail,
  renderExomemInviteEmail,
  renderExomemPlaceOpenedEmail,
  renderExomemWaitlistEmail,
  renderExomemWaitlistStillWaitingEmail,
  renderExomemWelcomeEmail,
  type RenderedExomemAccessEmail,
} from "@/lib/email-templates/exomem-access";
import {
  renderExomemAppSignoutEmail,
  renderExomemConfirmNewEmailEmail,
  renderExomemEmailChangingEmail,
  renderExomemDeletedEmail,
  renderExomemDeletionReminderEmail,
  renderExomemIncidentResolvedEmail,
  renderExomemMaintenanceScheduledEmail,
  renderExomemPaymentFailedEmail,
  renderExomemReadyEmail,
  renderExomemSubscriptionEndedEmail,
} from "@/lib/email-templates/exomem-lifecycle";
import {
  renderExomemCoveredInvitationEmail,
  renderExomemFriendInvitationEmail,
  renderExomemInvitationEndedEmail,
  renderExomemInvitationReminderEmail,
  renderExomemInvitationUsedEmail,
} from "@/lib/email-templates/exomem-invites";
import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import { renderExomemNewBrowserEmail } from "@/lib/email-templates/exomem-new-browser";
import { EXOMEM_SENDER } from "@/lib/exomem-hosted/mail-sender";
import {
  isSignInFactorNoticeChange,
  renderExomemSessionEmailCheckEmail,
  renderExomemSignInFactorNoticeEmail,
  type SignInFactorNoticeChange,
} from "@/lib/email-templates/exomem-sign-in-factors";
import {
  isTenantLockNoticeChange,
  renderExomemTenantLockNoticeEmail,
  type TenantLockNoticeChange,
} from "@/lib/email-templates/exomem-tenant-lock";
import {
  isTenantLockWaitOperation,
  type TenantLockWaitOperation,
} from "@/lib/exomem/tenant-lock-notice-copy";
import {
  renderExomemSignInResetCancelledEmail,
  renderExomemSignInResetDueEmail,
  renderExomemSignInResetExpiredEmail,
  renderExomemSignInResetFinishedEmail,
  renderExomemSignInResetReminderEmail,
  renderExomemSignInResetStartedEmail,
} from "@/lib/email-templates/exomem-sign-in-reset";
import { appsDisconnectedByRecovery, type DisconnectedApps } from "./recovery-disconnected-apps";
import { exomemPaddleDunningDays, loadExomemAccountView } from "./account-view";
import { cloudCancelledKeptUntil } from "./cloud-lifecycle";
import { cloudExportsEnabled } from "./cloud-exports";
import {
  executeExomemSql,
  readOwnerFactorState,
  withExomemTransaction,
  type ExomemSql,
} from "./db";
import { FIRST_PAYMENT_SOURCE_STATES } from "./entitlements";
import { deletionReminderAt, enqueueReadyEmails } from "./lifecycle-emails";
import { displayNameClaimedByApp } from "./client-platforms";
import { oauthClientDisplayName } from "./oauth-client-identity";
import type { OAuthClientDisplayNameSource } from "./client-platforms";
import { incidentStillResolved, maintenanceStillScheduled } from "./service-notice-emails";
import { fanOutServiceNoticeEmails } from "./service-notice-fanout";
import { SIGN_IN_RESET_BLOCK_MS } from "../exomem/access-limits";
import {
  readWhatsNewDigestPayload,
  renderWhatsNewDigest,
  whatsNewDigestStillHolds,
} from "./whats-new-digest/digest-email";
import { fanOutWhatsNewDigestEmails } from "./whats-new-digest/fan-out";
import { statusPageUrl } from "./status-page-url";
import type { ExomemInviteKind } from "./invitation-contract";
import { normalizeProviderMessageId, pruneProviderEvents } from "./email-provider-events";
import { buildOperationalEvent, emitOperationalEvent } from "./observability";
import { CURRENCY_CODE, MONEY_MINOR_UNITS, type ExomemMoney } from "@/lib/exomem/money";
import {
  exomemHomeUrl,
  exomemPageUrl,
  exomemPublicBaseUrlFromEnv,
  exomemPublicFragmentUrl,
  parseExomemPublicBaseUrl,
} from "./public-origin";
import {
  decryptSecret,
  encryptSecret,
  inviteCodePurpose,
  signInCodeForTokenDigest,
  tokenDigest,
  type SecretEnvelope,
} from "./security";

const MAX_EMAILS_PER_TICK = 20;
const LEASE_SECONDS = 60;
// Retries back off 1, 2, 4 … 60 minutes and continue until the email's own
// deadline (48 hours for a start link), so a provider outage costs nobody
// their place. An email with no deadline stops after this many attempts.
const MAX_ATTEMPTS_WITHOUT_DEADLINE = 10;
const MAX_BACKOFF_MINUTES = 60;
// Settled rows keep their recipient this long, for support questions.
const SETTLED_RECIPIENT_RETENTION_DAYS = 30;
// Email 07 looks again this often for cellctl to finish a deletion.
const DELETED_RECHECK_MINUTES = 5;
/**
 * The app sign-out notice's recent-use window (notify-owner-of-app-signout):
 * only an app the owner used this recently can lose reachability unnoticed.
 * One constant feeds the sweep's eligibility and the send-time recheck, which
 * must agree — a quiet grant gets no email and a quieter one cancels it.
 */
export const SIGNOUT_RECENT_USE_DAYS = 14;

type EmailRenderInput<P, C> = {
  payload: P;
  context: C;
  /** The zone of the person the email goes to, as `addressee` or the row gives it. */
  timeZone: string | null;
  /** Their email scheme, from the same source; `null` renders dark. */
  emailScheme: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
  now: Date;
  publicBaseUrl: string;
};

/** An account owner's address, time zone and email scheme, as the database holds them now. */
export type ExomemEmailAddressee = {
  email: string;
  timeZone: string | null;
  emailScheme: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
};

/**
 * The fact an email announces will hold later but does not yet: the row waits
 * until `until`. Waiting is not a delivery attempt, so it counts no attempt.
 * A deadline still applies while the row waits: the claim fails a row whose
 * `expires_at` has passed before it looks at `NotYet`.
 */
class NotYet {
  constructor(readonly until: Date) {}
}

/**
 * The fact still holds, but this email can no longer do its job, such as a start email whose code
 * is dead while its start link still holds a place. The row fails with `errorCode` and runs
 * `afterFailed`, which gives the place back, where `null` would only cancel the row.
 */
class Unusable {
  constructor(readonly errorCode: string) {}
}

/** A rendered email, with the custom headers that the kind sends along (`List-Unsubscribe`). */
type RenderedOutboxEmail = RenderedExomemAccessEmail & {
  headers?: Readonly<Record<string, string>>;
};

type EmailDefinition<P, C> = {
  /** Checks the decrypted payload's shape. `null` fails the row. */
  readPayload: (value: Record<string, unknown>) => P | null;
  /**
   * Re-checks, inside the claim's transaction, that the fact this email
   * announces still holds. `null` cancels the row, `NotYet` puts it back
   * until then, and `Unusable` fails it. Any other value is passed to `render`.
   */
  stillHolds: (tx: ExomemSql, payload: P) => Promise<C | NotYet | Unusable | null>;
  /**
   * For an email to an account's owner: where it goes, read by `stillHolds`,
   * so it reaches the owner's address, zone and scheme at send time. Without it the
   * email goes to the row's recipient: a start link to the address that asked
   * for it, and email 07 to the owner's address when the Exomem was deleted.
   */
  addressee?: (context: C) => ExomemEmailAddressee;
  /**
   * Renders the email after the claim, outside its transaction, so it may
   * wait on a fact the claim must not hold its lock for, such as Paddle's price.
   */
  render: (input: EmailRenderInput<P, C>) => RenderedOutboxEmail | Promise<RenderedOutboxEmail>;
  afterSent?: (tx: ExomemSql, payload: P) => Promise<void>;
  /** `errorCode` is the one the row records, so a linked record can name the same cause. */
  afterFailed?: (tx: ExomemSql, payload: P, errorCode: string) => Promise<void>;
  /**
   * Claimed only while no other kind is ready, for an email that anybody can
   * cause for any address, so a flood of it never delays anyone else's mail.
   */
  claimedLast?: true;
  /**
   * Claimed after every other kind, `claimedLast` ones included: bulk mail
   * that nobody waits for (the monthly digest). The claim order has three
   * tiers: every other kind, then `claimedLast`, then this.
   */
  lowestPriority?: true;
  /**
   * A provider refusal fails it at once instead of retrying it until its
   * deadline. Only for a kind without `afterFailed`, whose failure takes
   * nothing from anyone; the drain ignores the flag on any other kind.
   */
  failsWhenRefused?: true;
};

function defineEmail<P, C>(definition: EmailDefinition<P, C>): EmailDefinition<P, C> {
  return definition;
}

// Format checks on ids before they reach a `::uuid` cast: a malformed id
// would abort the claim's transaction on every tick instead of failing one row.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The cell id shape of migration 0056's `exomem_cloud_cells_cell_id_check`.
const CELL_ID = /^[a-z2-7]{16}$/;

function readFields<K extends string>(
  value: Record<string, unknown>,
  keys: readonly K[]
): Record<K, string> | null {
  if (value.version !== 1) return null;
  if (Object.keys(value).sort().join(",") !== [...keys, "version"].sort().join(",")) return null;
  const fields = {} as Record<K, string>;
  for (const key of keys) {
    const field = value[key];
    if (typeof field !== "string" || field.length === 0) return null;
    fields[key] = field;
  }
  return fields;
}

export type StartLinkPayload = {
  version: 1;
  inviteId: string;
  token: string;
  expiresAt: string;
};

/**
 * A start or invitation email that carries a code: the invitation, the code's own credential
 * (`exomem_invite_codes`) and the invitation's expiry. It holds no token: the code is derived from
 * the stored credential's digest when the email is sent.
 */
export type InviteCodePayload = {
  version: 1;
  inviteId: string;
  codeId: string;
  expiresAt: string;
};

function readInviteCodePayload(value: Record<string, unknown>): InviteCodePayload | null {
  const fields = readFields(value, ["inviteId", "codeId", "expiresAt"] as const);
  if (
    !fields ||
    !UUID.test(fields.inviteId) ||
    !UUID.test(fields.codeId) ||
    !Number.isFinite(Date.parse(fields.expiresAt))
  ) {
    return null;
  }
  return { version: 1, ...fields };
}

export type WaitlistPayload = { version: 1; entryId: string };

function readWaitlistPayload(value: Record<string, unknown>): WaitlistPayload | null {
  const fields = readFields(value, ["entryId"] as const);
  return fields && UUID.test(fields.entryId) ? { version: 1, ...fields } : null;
}

/** A person's waitlist entry, while they still wait. */
async function stillOnWaitlist(tx: ExomemSql, payload: WaitlistPayload): Promise<true | null> {
  const { rows } = await tx`
    /* exomem:email-waitlist-still-waiting */
    SELECT 1 FROM exomem_waitlist_entries
    WHERE id = ${payload.entryId}::uuid AND admitted_at IS NULL
  `;
  return rows.length === 1 ? true : null;
}

export type HoldReminderPayload = {
  version: 1;
  cellId: string;
  holdEndsAt: string;
  inviterName: string | null;
};

function readStartLinkPayload(value: Record<string, unknown>): StartLinkPayload | null {
  const fields = readFields(value, ["inviteId", "token", "expiresAt"] as const);
  if (!fields || !UUID.test(fields.inviteId) || !Number.isFinite(Date.parse(fields.expiresAt))) {
    return null;
  }
  return { version: 1, ...fields };
}

/** The invitation row behind a start link, while its token is the row's and the row is live. */
async function startLinkStillUsable(
  tx: ExomemSql,
  payload: StartLinkPayload
): Promise<true | null> {
  const digest = tokenDigest(payload.token);
  if (!digest) return null;
  const { rows } = await tx`
    /* exomem:email-start-link-live */
    SELECT 1
    FROM exomem_invites
    WHERE id = ${payload.inviteId}::uuid
      AND token_digest = ${digest}
      AND consumed_at IS NULL
      AND revoked_at IS NULL
      AND expires_at > now()
  `;
  return rows.length === 1 ? true : null;
}

/**
 * The code a start or invitation email carries, with its deadline, while the code can still be
 * used: its deadline (the end of the asking browser's challenge) is more than a minute away, and
 * no newer code was issued to the same browser, which only accepts its newest. Null when the
 * invitation is gone (used, revoked or expired). `Unusable` when the invitation is live but the
 * code is not: the email is never sent with a dead code.
 */
async function liveInviteCode(
  tx: ExomemSql,
  payload: InviteCodePayload
): Promise<(InviteCodePayload & { code: string; codeExpiresAt: string }) | Unusable | null> {
  const { rows } = await tx`
    /* exomem:email-invite-code-live */
    SELECT code.token_digest, code.expires_at, invite.self_serve,
           code.expires_at > now() + ${CODE_EMAIL_MIN_LIFE_MS / 1000} * interval '1 second'
             AS in_time,
           EXISTS (
             SELECT 1 FROM exomem_invite_codes AS newer
             JOIN exomem_invites AS newer_invite ON newer_invite.id = newer.invite_id
             WHERE newer.start_browser_digest = code.start_browser_digest
               AND newer_invite.email_normalized = invite.email_normalized
               AND newer.created_at > code.created_at
           ) AS replaced
    FROM exomem_invite_codes AS code
    JOIN exomem_invites AS invite ON invite.id = code.invite_id
    WHERE code.id = ${payload.codeId}::uuid
      AND invite.id = ${payload.inviteId}::uuid
      AND invite.consumed_at IS NULL
      AND invite.revoked_at IS NULL
      AND invite.expires_at > now()
  `;
  const row = rows[0] as
    | {
        token_digest: Buffer;
        expires_at: Date | string;
        self_serve: boolean;
        in_time: boolean;
        replaced: boolean;
      }
    | undefined;
  if (!row) return null;
  // A replaced code is the person asking again before this email went out, not a stall, so it
  // has its own code, which the email health proof does not count.
  if (row.replaced) return new Unusable("EMAIL_CODE_REPLACED");
  if (!row.in_time) return new Unusable("EMAIL_CODE_DEAD");
  return {
    ...payload,
    code: signInCodeForTokenDigest(
      Buffer.from(row.token_digest),
      inviteCodePurpose(row.self_serve)
    ),
    codeExpiresAt: new Date(row.expires_at).toISOString(),
  };
}

/** The code works only once its email was sent: an undelivered code opens nothing. */
async function markInviteCodeSent(
  tx: ExomemSql,
  payload: { codeId: string; inviteId: string }
): Promise<void> {
  await tx`
    /* exomem:email-invite-code-sent */
    UPDATE exomem_invite_codes SET sent_at = COALESCE(sent_at, now())
    WHERE id = ${payload.codeId}::uuid
  `;
  await markStartLinkDelivered(tx, payload);
}

async function markStartLinkDelivered(tx: ExomemSql, payload: { inviteId: string }): Promise<void> {
  await tx`
    /* exomem:email-start-link-delivered */
    UPDATE exomem_invites
    SET delivery_state = 'sent',
        delivery_attempts = delivery_attempts + 1,
        delivered_at = now(),
        delivery_error_code = NULL
    WHERE id = ${payload.inviteId}::uuid AND consumed_at IS NULL AND revoked_at IS NULL
  `;
}

/**
 * The token exists only in this email, so an undelivered start link is a
 * promise of capacity that nobody can use. Revoking it gives the place back.
 * A promoted waitlist entry stays admitted: re-queuing it would promote the
 * same unreachable address again and again at the head of the queue.
 */
async function revokeUndeliveredStartLink(
  tx: ExomemSql,
  payload: { inviteId: string },
  errorCode: string
): Promise<void> {
  await tx`
    /* exomem:email-start-link-undelivered */
    UPDATE exomem_invites
    SET delivery_state = 'failed',
        delivery_error_code = ${errorCode},
        revoked_at = COALESCE(revoked_at, now())
    WHERE id = ${payload.inviteId}::uuid AND consumed_at IS NULL
  `;
}

function startLinkUrl(input: { publicBaseUrl: string; payload: StartLinkPayload }): string {
  return exomemPublicFragmentUrl(input.publicBaseUrl, "/exomem/invite", input.payload.token);
}

type FieldShape = "uuid" | "cellId" | "instant" | "boolean";
type FieldValue<F extends FieldShape> = F extends "boolean" ? boolean : string;

/**
 * Reads a version-1 payload with exactly these fields, each checked for its
 * shape. `null` fails the row.
 */
function readShape<S extends Record<string, FieldShape>>(
  value: Record<string, unknown>,
  shape: S
): ({ version: 1 } & { [K in keyof S]: FieldValue<S[K]> }) | null {
  if (value.version !== 1) return null;
  const keys = Object.keys(shape);
  if (Object.keys(value).sort().join(",") !== [...keys, "version"].sort().join(",")) return null;
  for (const key of keys) {
    const field = value[key];
    const ok =
      shape[key] === "boolean"
        ? typeof field === "boolean"
        : typeof field === "string" &&
          (shape[key] === "uuid"
            ? UUID.test(field)
            : shape[key] === "cellId"
              ? CELL_ID.test(field)
              : Number.isFinite(Date.parse(field)));
    if (!ok) return null;
  }
  return value as { version: 1 } & { [K in keyof S]: FieldValue<S[K]> };
}

export type ReadyPayload = { version: 1; cellId: string };
export type PaymentFailedPayload = { version: 1; tenantId: string; graceStartedAt: string };
/** `endedAt` is the cell's cancellation claim: it names one ended period. */
export type SubscriptionEndedPayload = {
  version: 1;
  cellId: string;
  endedAt: string;
  reminderScheduled: boolean;
};
export type DeletionReminderPayload = { version: 1; cellId: string; endedAt: string };
export type DeletedPayload = { version: 1; tenantId: string; deletedAt: string };

/** A service notice's email names the notice and the tenant; the facts are read at send. */
function readServiceNoticePayload(value: Record<string, unknown>) {
  return readShape(value, { noticeId: "uuid", tenantId: "uuid" });
}

function supportUrl(publicBaseUrl: string): string {
  return exomemPageUrl(publicBaseUrl, "/exomem/support").toString();
}

/** Home's export, which an ended owner opens for a copy; null while Home offers no export. */
export function exportUrl(publicBaseUrl: string): string | null {
  return cloudExportsEnabled() ? exomemHomeUrl(publicBaseUrl, HOME_YOUR_DATA_ANCHOR) : null;
}

type OwnerRow = {
  owner_email: string;
  time_zone: string | null;
  email_scheme: ExomemEmailScheme | null;
  theme_choice?: ExomemThemeChoice | null;
};

function ownerOf(row: OwnerRow): ExomemEmailAddressee {
  return {
    email: row.owner_email,
    timeZone: row.time_zone,
    emailScheme: row.email_scheme,
    themeChoice: row.theme_choice ?? null,
  };
}

/**
 * Email 03's plan facts, as Home shows them (loadExomemAccountView): the next
 * payment's amount as Paddle reports it, and the inviter whose friend price
 * is on the plan. Each is `null` when unknown, and the email leaves it out.
 */
async function readyPlan(account: {
  userId: string;
  tenantId: string;
}): Promise<{ price: ExomemMoney | null; friendInviterName: string | null }> {
  try {
    const view = await loadExomemAccountView({ ...account, reviewerCredentialId: null });
    return {
      price: view.nextPaymentAmount.value,
      friendInviterName: view.plan.friendPrice.applied ? view.plan.friendPrice.inviterName : null,
    };
  } catch {
    console.error("exomem: ready email plan facts unavailable");
    return { price: null, friendInviterName: null };
  }
}

type EndedContext = { owner: ExomemEmailAddressee; keptUntil: Date; checkedAt: Date };

/**
 * An ended period still holds while its cell is read-only under the same
 * cancellation claim, the subscription is still cancelled, no deletion has
 * started, and the kept window, from the entitlement's current
 * `source_occurred_at`, is still open. `checkedAt` is the database's clock,
 * the one the outbox schedules by.
 */
async function endedPeriodStillHolds(
  tx: ExomemSql,
  payload: { cellId: string; endedAt: string }
): Promise<EndedContext | null> {
  const { rows } = await tx`
    /* exomem:email-ended-period-still-holds */
    SELECT owner.email::text AS owner_email, tenant.time_zone, tenant.email_scheme, tenant.theme_choice,
           entitlement.source_occurred_at, now() AS checked_at
    FROM exomem_cloud_cells AS cell
    JOIN exomem_tenants AS tenant ON tenant.id = cell.tenant_id
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id
    JOIN exomem_entitlements AS entitlement ON entitlement.tenant_id = cell.tenant_id
    WHERE cell.cell_id = ${payload.cellId}
      AND cell.desired_state = 'read_only'
      AND cell.cancellation_notice_sent_at = ${payload.endedAt}::timestamptz
      AND entitlement.source = 'paddle'
      AND entitlement.source_state = 'cancelled'
      AND entitlement.manual_suspended_at IS NULL
      AND entitlement.source_occurred_at IS NOT NULL
      AND tenant.status NOT IN ('deletion_pending', 'deleted')
  `;
  const row = rows[0] as
    | (OwnerRow & { source_occurred_at: Date | string; checked_at: Date | string })
    | undefined;
  if (!row) return null;
  const keptUntil = cloudCancelledKeptUntil(new Date(row.source_occurred_at));
  const checkedAt = new Date(row.checked_at);
  return keptUntil > checkedAt ? { owner: ownerOf(row), keptUntil, checkedAt } : null;
}

/** The invitee reminder (email 11) goes this many days before an invitation ends. */
export const INVITATION_REMINDER_LEAD_DAYS = 3;

/** The dedupe keys of the emails that carry an invitation's link; each is keyed by the invitation's id. */
export function invitationEmailDedupeKey(inviteId: string): string {
  return `invite:${inviteId}`;
}

export function invitationReminderDedupeKey(inviteId: string): string {
  return `invite-reminder:${inviteId}`;
}

/** Every invitation-waiting email of one invitation starts with this; a window number follows. */
export function invitationWaitingDedupePrefix(inviteId: string): string {
  return `invitation-waiting:${inviteId}:`;
}

export type FriendInvitationPayload = StartLinkPayload & {
  usualAmount: string;
  usualCurrency: string;
  friendAmount: string;
  friendCurrency: string;
};

export type InvitationNoticePayload = { version: 1; inviteId: string };

function readFriendInvitationPayload(
  value: Record<string, unknown>
): FriendInvitationPayload | null {
  const fields = readFields(value, [
    "inviteId",
    "token",
    "expiresAt",
    "usualAmount",
    "usualCurrency",
    "friendAmount",
    "friendCurrency",
  ] as const);
  if (
    !fields ||
    !UUID.test(fields.inviteId) ||
    !Number.isFinite(Date.parse(fields.expiresAt)) ||
    !MONEY_MINOR_UNITS.test(fields.usualAmount) ||
    !MONEY_MINOR_UNITS.test(fields.friendAmount) ||
    !CURRENCY_CODE.test(fields.usualCurrency) ||
    !CURRENCY_CODE.test(fields.friendCurrency)
  ) {
    return null;
  }
  return { version: 1, ...fields };
}

function readInvitationNoticePayload(
  value: Record<string, unknown>
): InvitationNoticePayload | null {
  const fields = readFields(value, ["inviteId"] as const);
  return fields && UUID.test(fields.inviteId) ? { version: 1, ...fields } : null;
}

type UsableInvitation = {
  kind: ExomemInviteKind;
  email: string;
  inviterName: string | null;
  note: string | null;
  /** The invitee's, when their address already has an Exomem account. */
  timeZone: string | null;
  /** The same: an invitation records no scheme, and never the inviter's. */
  emailScheme: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
};

/**
 * The time zone and the email scheme the Exomem account at this address last
 * reported, each null when none is known; the email then labels its dates
 * UTC, or is dark. Read at send time, so a value reported after the email
 * was queued still counts.
 */
async function accountPreferences(
  tx: ExomemSql,
  email: string
): Promise<{
  timeZone: string | null;
  emailScheme: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}> {
  // A user owns at most one tenant (exomem_tenants.owner_user_id is UNIQUE).
  const { rows } = await tx`
    /* exomem:email-account-preferences */
    SELECT tenant.time_zone, tenant.email_scheme, tenant.theme_choice
    FROM exomem_users
    JOIN exomem_tenants AS tenant ON tenant.owner_user_id = exomem_users.id
    WHERE exomem_users.email = ${email}
      AND exomem_users.deleted_at IS NULL
  `;
  const row = rows[0] as
    | {
        time_zone: string | null;
        email_scheme: ExomemEmailScheme | null;
        theme_choice?: ExomemThemeChoice | null;
      }
    | undefined;
  return {
    timeZone: row?.time_zone ?? null,
    emailScheme: row?.email_scheme ?? null,
    themeChoice: row?.theme_choice ?? null,
  };
}

/**
 * The invitation behind an invitation email, while its token can still be
 * used. Names and the note are read here, not stored in the payload, so an
 * account deletion that clears them also stops them being sent.
 */
async function usableInvitation(
  tx: ExomemSql,
  payload: StartLinkPayload
): Promise<UsableInvitation | null> {
  const digest = tokenDigest(payload.token);
  if (!digest) return null;
  const { rows } = await tx`
    /* exomem:email-invitation-usable */
    SELECT kind, email_normalized::text AS email, inviter_name, note
    FROM exomem_invites
    WHERE id = ${payload.inviteId}::uuid
      AND token_digest = ${digest}
      AND consumed_at IS NULL
      AND revoked_at IS NULL
      AND expires_at > now()
  `;
  const row = rows[0] as
    | {
        kind: UsableInvitation["kind"];
        email: string;
        inviter_name: string | null;
        note: string | null;
      }
    | undefined;
  if (!row) return null;
  return {
    kind: row.kind,
    email: row.email,
    inviterName: row.inviter_name,
    note: row.note,
    ...(await accountPreferences(tx, row.email)),
  };
}

/** A friend or covered invitation's email names the inviter; without the name it is not sent. */
async function namedInvitation(
  tx: ExomemSql,
  payload: StartLinkPayload,
  kind: "friend" | "covered"
): Promise<(UsableInvitation & { inviterName: string }) | null> {
  const invitation = await usableInvitation(tx, payload);
  return invitation?.kind === kind && invitation.inviterName
    ? { ...invitation, inviterName: invitation.inviterName }
    : null;
}

function invitationUrl(input: { publicBaseUrl: string; payload: StartLinkPayload }): string {
  return exomemPublicFragmentUrl(input.publicBaseUrl, "/exomem/invite", input.payload.token);
}

type EmailChangePayload = { version: 1; tenantId: string; requestId: string; token: string };

function readEmailChangePayload(value: Record<string, unknown>): EmailChangePayload | null {
  const fields = readFields(value, ["tenantId", "requestId", "token"] as const);
  return fields &&
    UUID.test(fields.tenantId) &&
    UUID.test(fields.requestId) &&
    tokenDigest(fields.token)
    ? { version: 1, ...fields }
    : null;
}

async function emailChangeStillPending(
  tx: ExomemSql,
  payload: EmailChangePayload,
  action: "confirm" | "cancel"
) {
  // Claims hold the outbox row; this read takes no account locks. Redemption rechecks the capability under its tenant lock.
  const { rows } = await tx`
    SELECT change.proposed_email::text AS proposed_email, change.expires_at
    FROM exomem_email_changes AS change
    JOIN exomem_tenants AS tenant ON tenant.id = change.tenant_id
    WHERE change.id = ${payload.requestId}::uuid AND change.tenant_id = ${payload.tenantId}::uuid
      AND change.expires_at > now() AND tenant.deleted_at IS NULL
      AND tenant.status NOT IN ('deleted', 'deletion_pending')
      AND ((${action} = 'confirm' AND change.confirmation_digest = ${tokenDigest(payload.token)})
        OR (${action} = 'cancel' AND change.cancellation_digest = ${tokenDigest(payload.token)}))
  `;
  return (rows[0] as { proposed_email: string; expires_at: Date | string } | undefined) ?? null;
}

type SignInFactorNoticePayload = {
  version: 1;
  tenantId: string;
  change: SignInFactorNoticeChange;
  occurredAt: string;
  factorName: string | null;
  firstFactor: boolean;
};

type TenantLockNoticePayload = {
  version: 1;
  tenantId: string;
  change: TenantLockNoticeChange;
  occurredAt: string;
  retryAt: string | null;
  operation: TenantLockWaitOperation | null;
};

function readTenantLockNoticePayload(
  value: Record<string, unknown>
): TenantLockNoticePayload | null {
  // A notice queued before `operation` existed lacks the key and reads as null.
  const keys = ["change", "occurredAt", "operation", "retryAt", "tenantId", "version"];
  const present = Object.keys(value).sort().join(",");
  const withoutOperation = keys.filter((key) => key !== "operation").join(",");
  if (value.version !== 1 || (present !== keys.join(",") && present !== withoutOperation)) {
    return null;
  }
  const { tenantId, change, occurredAt, retryAt } = value;
  const operation = value.operation ?? null;
  if (
    typeof tenantId !== "string" ||
    !UUID.test(tenantId) ||
    !isTenantLockNoticeChange(change) ||
    typeof occurredAt !== "string" ||
    Number.isNaN(Date.parse(occurredAt)) ||
    (retryAt !== null && (typeof retryAt !== "string" || Number.isNaN(Date.parse(retryAt)))) ||
    (operation !== null && !isTenantLockWaitOperation(operation))
  ) {
    return null;
  }
  return {
    version: 1,
    tenantId,
    change,
    occurredAt,
    retryAt: retryAt as string | null,
    operation: operation as TenantLockWaitOperation | null,
  };
}

function readSignInFactorNoticePayload(
  value: Record<string, unknown>
): SignInFactorNoticePayload | null {
  const keys = ["change", "factorName", "firstFactor", "occurredAt", "tenantId", "version"];
  if (value.version !== 1 || Object.keys(value).sort().join(",") !== keys.join(",")) return null;
  const { tenantId, change, occurredAt, factorName, firstFactor } = value;
  if (
    typeof tenantId !== "string" ||
    !UUID.test(tenantId) ||
    !isSignInFactorNoticeChange(change) ||
    typeof occurredAt !== "string" ||
    Number.isNaN(Date.parse(occurredAt)) ||
    (factorName !== null && (typeof factorName !== "string" || factorName.length > 64)) ||
    typeof firstFactor !== "boolean"
  ) {
    return null;
  }
  return { version: 1, tenantId, change, occurredAt, factorName, firstFactor };
}

type NewBrowserSignInPayload = {
  version: 1;
  tenantId: string;
  /** The name that `browserName` gave the browser, or null. */
  browser: string | null;
  at: string;
  /** True for the one email that waits while the limit holds. */
  further: boolean;
};

function readNewBrowserSignInPayload(
  value: Record<string, unknown>
): NewBrowserSignInPayload | null {
  const { browser, ...rest } = value;
  if (browser !== null && typeof browser !== "string") return null;
  const fields = readShape(rest, { tenantId: "uuid", at: "instant", further: "boolean" });
  return fields && { ...fields, browser };
}

/** The owner of a live account that is no reviewer's, as the factor emails address it. */
async function liveOwnerOf(tx: ExomemSql, tenantId: string): Promise<ExomemEmailAddressee | null> {
  const { rows } = await tx`
    /* exomem:email-live-owner */
    SELECT owner.email::text AS owner_email, tenant.time_zone, tenant.email_scheme, tenant.theme_choice
    FROM exomem_tenants AS tenant
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id AND owner.deleted_at IS NULL
    WHERE tenant.id = ${tenantId}::uuid
      AND tenant.status IN ('provisioning', 'active', 'suspended') AND tenant.deleted_at IS NULL
      AND NOT tenant.marketplace_reviewer_purpose
  `;
  const row = rows[0] as OwnerRow | undefined;
  return row ? ownerOf(row) : null;
}

/** The reset row's state for an email's send-time recheck, with the owner addressee. */
type ResetEmailContext = {
  owner: ExomemEmailAddressee;
  reset: {
    state: string;
    requested_at: Date;
    due_at: Date;
    closes_at: Date;
    ended_at: Date | null;
    cancel_reason: string | null;
    owner_proved: boolean;
  };
};

async function resetForEmail(
  tx: ExomemSql,
  resetId: string,
  tenantId: string
): Promise<ResetEmailContext | null> {
  const { rows } = await tx`
    /* exomem:email-reset-row */
    SELECT state, requested_at, due_at, closes_at, ended_at, cancel_reason, owner_proved
    FROM exomem_sign_in_resets WHERE id = ${resetId}::uuid AND tenant_id = ${tenantId}::uuid
  `;
  const reset = rows[0] as ResetEmailContext["reset"] | undefined;
  if (!reset) return null;
  const owner = await liveOwnerOf(tx, tenantId);
  return owner ? { owner, reset } : null;
}

/** The start email's payload carries the reset's times; the cancel page's address is public. */
function readSignInResetStartedPayload(value: Record<string, unknown>) {
  const keys = ["dueAt", "requestedAt", "resetId", "tenantId", "version"];
  if (value.version !== 1 || Object.keys(value).sort().join(",") !== keys.join(",")) return null;
  const { tenantId, resetId, requestedAt, dueAt } = value;
  if (
    typeof tenantId !== "string" ||
    !UUID.test(tenantId) ||
    typeof resetId !== "string" ||
    !UUID.test(resetId) ||
    typeof requestedAt !== "string" ||
    Number.isNaN(Date.parse(requestedAt)) ||
    typeof dueAt !== "string" ||
    Number.isNaN(Date.parse(dueAt))
  ) {
    return null;
  }
  return { version: 1 as const, tenantId, resetId, requestedAt, dueAt };
}

/** The cancellation's payload names the row; the reason is re-read at send time anyway. */
function readSignInResetPayload(value: Record<string, unknown>) {
  return readShape(value, { resetId: "uuid", tenantId: "uuid" });
}

const EXOMEM_EMAILS = {
  /** Email 16 is fixed to the proposed address; later owner changes never redirect it. */
  email_change_confirmation: defineEmail({
    readPayload: readEmailChangePayload,
    stillHolds: (tx, payload) => emailChangeStillPending(tx, payload, "confirm"),
    render: ({ payload, context, now, timeZone, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemConfirmNewEmailEmail({
        confirmUrl: exomemPublicFragmentUrl(
          publicBaseUrl,
          "/exomem/email-change/confirm",
          payload.token
        ),
        newEmail: context.proposed_email,
        expiresAt: new Date(context.expires_at),
        now,
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /** Email 16b is fixed to the original inbox and grants cancellation only. */
  email_change_cancellation: defineEmail({
    readPayload: readEmailChangePayload,
    stillHolds: (tx, payload) => emailChangeStillPending(tx, payload, "cancel"),
    render: ({ payload, context, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemEmailChangingEmail({
        homeUrl: exomemPublicFragmentUrl(
          publicBaseUrl,
          "/exomem/email-change/cancel",
          payload.token
        ),
        newEmail: context.proposed_email,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /**
   * Email 01w: the code for a start link from "Start with your email", for the browser that
   * asked. It is sent only while its code can still be used (`liveInviteCode`). A row whose code
   * is dead while its start link is live fails and revokes the link, so its Cloud place returns:
   * nobody can use a start link whose only code is dead. A row queued before codes had their own
   * credential holds a token that no page can redeem any more, so it fails the same way.
   */
  start: defineEmail({
    readPayload: (value) => readInviteCodePayload(value) ?? readStartLinkPayload(value),
    stillHolds: async (tx, payload) =>
      "codeId" in payload
        ? liveInviteCode(tx, payload)
        : (await startLinkStillUsable(tx, payload)) && new Unusable("EMAIL_CODE_DEAD"),
    render: ({ context, now, timeZone, emailScheme, themeChoice }) =>
      renderExomemWelcomeEmail({
        signInCode: context.code,
        codeExpiresAt: new Date(context.codeExpiresAt),
        now,
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
    afterSent: (tx, payload) =>
      "codeId" in payload ? markInviteCodeSent(tx, payload) : Promise.resolve(),
    afterFailed: revokeUndeliveredStartLink,
  }),
  /** A waiting person's place opened: their start link. */
  place_opened: defineEmail({
    readPayload: readStartLinkPayload,
    stillHolds: startLinkStillUsable,
    render: (input) =>
      renderExomemPlaceOpenedEmail({
        accessUrl: startLinkUrl(input),
        expiresAt: new Date(input.payload.expiresAt),
        timeZone: input.timeZone,
        scheme: input.emailScheme,
        themeChoice: input.themeChoice,
      }),
    afterSent: markStartLinkDelivered,
    afterFailed: revokeUndeliveredStartLink,
  }),
  /** A person joined the waitlist. It holds while they still wait. */
  waitlist: defineEmail({
    readPayload: readWaitlistPayload,
    stillHolds: stillOnWaitlist,
    render: ({ emailScheme, themeChoice }) =>
      renderExomemWaitlistEmail({ scheme: emailScheme, themeChoice }),
    claimedLast: true,
    failsWhenRefused: true,
  }),
  /**
   * A person who already waits asked to start again: they keep their place
   * and are told so. It holds while they still wait. Anybody can ask for any
   * address, so it waits behind everyone else's mail like the waitlist email.
   */
  waitlist_still_waiting: defineEmail({
    readPayload: readWaitlistPayload,
    stillHolds: stillOnWaitlist,
    render: ({ emailScheme, themeChoice }) =>
      renderExomemWaitlistStillWaitingEmail({ scheme: emailScheme, themeChoice }),
    claimedLast: true,
    failsWhenRefused: true,
  }),
  /**
   * A person with no account asked to start while an operator invitation to their address is
   * still open: the code of the request's own credential, for the browser that asked. The
   * invitation's own link is untouched, so the invitation email keeps working whatever becomes of
   * this one. It holds only while its code can still be used (`liveInviteCode`): a refused send
   * is retried until the code's deadline, when the outbox row expires, and a row still queued
   * then is cancelled instead of sent with a dead code. A row queued before codes had their own
   * credential holds a token or only `{version, inviteId}`: it is cancelled, as a rejected
   * payload would count as a failed email in the health proof.
   */
  invitation_waiting: defineEmail({
    readPayload: (value): InviteCodePayload | StartLinkPayload | InvitationNoticePayload | null =>
      readInviteCodePayload(value) ??
      readStartLinkPayload(value) ??
      readInvitationNoticePayload(value),
    // A dead code cancels the row: the operator's invitation and its own link stay as they are.
    stillHolds: async (tx, payload) => {
      const live = "codeId" in payload ? await liveInviteCode(tx, payload) : null;
      return live instanceof Unusable ? null : live;
    },
    render: ({ context, now, timeZone, emailScheme, themeChoice }) =>
      renderExomemInvitationWaitingEmail({
        signInCode: context.code,
        codeExpiresAt: new Date(context.codeExpiresAt),
        expiresAt: new Date(context.expiresAt),
        now,
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
    afterSent: (tx, payload) =>
      "codeId" in payload ? markInviteCodeSent(tx, payload) : Promise.resolve(),
    claimedLast: true,
  }),
  /**
   * Email 18: two days before an unpaid hold ends. It holds only while the
   * cell is still stopped and the tenant has not paid for the first time.
   * It names the inviter from the invitation that admitted the tenant, read
   * when it is sent, so an inviter's account deletion also removes the name.
   */
  hold_reminder: defineEmail({
    readPayload: (value): HoldReminderPayload | null => {
      const { inviterName, ...rest } = value;
      if (!("inviterName" in value)) return null;
      if (inviterName !== null && (typeof inviterName !== "string" || inviterName.length === 0)) {
        return null;
      }
      const fields = readFields(rest, ["cellId", "holdEndsAt"] as const);
      if (
        !fields ||
        !CELL_ID.test(fields.cellId) ||
        !Number.isFinite(Date.parse(fields.holdEndsAt))
      ) {
        return null;
      }
      return { version: 1, ...fields, inviterName };
    },
    stillHolds: async (
      tx,
      payload
    ): Promise<{ owner: ExomemEmailAddressee; inviterName: string | null } | null> => {
      const { rows } = await tx`
        /* exomem:email-hold-reminder-still-unpaid */
        SELECT owner.email::text AS owner_email, tenant.time_zone, tenant.email_scheme, tenant.theme_choice,
               (
                 SELECT invite.inviter_name
                 FROM exomem_invites AS invite
                 WHERE invite.redeemed_tenant_id = tenant.id AND invite.inviter_name IS NOT NULL
                 ORDER BY invite.consumed_at DESC
                 LIMIT 1
               ) AS inviter_name
        FROM exomem_cloud_cells AS cell
        JOIN exomem_tenants AS tenant ON tenant.id = cell.tenant_id
        JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id
        JOIN exomem_entitlements AS entitlement ON entitlement.tenant_id = cell.tenant_id
        WHERE cell.cell_id = ${payload.cellId}
          AND cell.desired_state = 'stopped'
          AND entitlement.source = 'paddle'
          AND entitlement.source_state = ANY(${[...FIRST_PAYMENT_SOURCE_STATES]}::text[])
      `;
      const row = rows[0] as (OwnerRow & { inviter_name: string | null }) | undefined;
      return row ? { owner: ownerOf(row), inviterName: row.inviter_name } : null;
    },
    addressee: (context) => context.owner,
    render: ({ payload, context, timeZone, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemHoldReminderEmail({
        setupUrl: exomemPageUrl(publicBaseUrl, "/exomem/setup").toString(),
        holdEndsAt: new Date(payload.holdEndsAt),
        inviterName: context.inviterName,
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /**
   * Email 03: the first time an admitted cell is ready. It holds while the
   * cell is still running and ready, and never for a marketplace reviewer's
   * tenant.
   */
  ready: defineEmail({
    readPayload: (value): ReadyPayload | null => readShape(value, { cellId: "cellId" }),
    stillHolds: async (
      tx,
      payload
    ): Promise<{
      owner: ExomemEmailAddressee;
      account: { userId: string; tenantId: string };
      covered: boolean;
      nextPaymentAt: Date | null;
      connected: boolean;
    } | null> => {
      const { rows } = await tx`
        /* exomem:email-ready-still-ready */
        SELECT owner.email::text AS owner_email,
               owner.id AS owner_user_id,
               tenant.id AS tenant_id,
               tenant.time_zone,
               tenant.email_scheme, tenant.theme_choice,
               entitlement.source,
               entitlement.provider_next_billed_at,
               EXISTS (
                 SELECT 1 FROM exomem_oauth_grants AS grant_row
                 WHERE grant_row.tenant_id = cell.tenant_id AND grant_row.revoked_at IS NULL
               ) AS connected
        FROM exomem_cloud_cells AS cell
        JOIN exomem_tenants AS tenant ON tenant.id = cell.tenant_id
        JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id
        JOIN exomem_entitlements AS entitlement ON entitlement.tenant_id = cell.tenant_id
        WHERE cell.cell_id = ${payload.cellId}
          AND cell.ready
          AND cell.desired_state = 'running'
          AND cell.observed_state = 'running'
          AND tenant.status = 'active'
          AND NOT tenant.marketplace_reviewer_purpose
      `;
      const row = rows[0] as
        | (OwnerRow & {
            owner_user_id: string;
            tenant_id: string;
            source: string;
            provider_next_billed_at: Date | string | null;
            connected: boolean;
          })
        | undefined;
      if (!row) return null;
      return {
        owner: ownerOf(row),
        account: { userId: row.owner_user_id, tenantId: row.tenant_id },
        covered: row.source === "complimentary",
        nextPaymentAt: row.provider_next_billed_at ? new Date(row.provider_next_billed_at) : null,
        connected: row.connected,
      };
    },
    addressee: (context) => context.owner,
    render: async ({ context, timeZone, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemReadyEmail({
        homeUrl: exomemHomeUrl(publicBaseUrl),
        // No name is stored for an owner yet.
        recipientName: null,
        connected: context.connected,
        billing: context.covered
          ? null
          : { ...(await readyPlan(context.account)), nextPaymentAt: context.nextPaymentAt },
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /**
   * Email 04: the move into past due. It holds while the same past-due period
   * is still open and no deletion has started.
   */
  payment_failed: defineEmail({
    readPayload: (value): PaymentFailedPayload | null =>
      readShape(value, { tenantId: "uuid", graceStartedAt: "instant" }),
    stillHolds: async (tx, payload): Promise<{ owner: ExomemEmailAddressee } | null> => {
      const { rows } = await tx`
        /* exomem:email-payment-failed-still-past-due */
        SELECT owner.email::text AS owner_email, tenant.time_zone, tenant.email_scheme, tenant.theme_choice
        FROM exomem_entitlements AS entitlement
        JOIN exomem_tenants AS tenant ON tenant.id = entitlement.tenant_id
        JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id
        WHERE entitlement.tenant_id = ${payload.tenantId}::uuid
          AND entitlement.source = 'paddle'
          AND entitlement.source_state = 'past_due'
          AND entitlement.grace_started_at = ${payload.graceStartedAt}::timestamptz
          AND tenant.status NOT IN ('deletion_pending', 'deleted')
      `;
      const row = rows[0] as OwnerRow | undefined;
      return row ? { owner: ownerOf(row) } : null;
    },
    addressee: (context) => context.owner,
    render: ({ payload, timeZone, emailScheme, themeChoice, publicBaseUrl }) => {
      const days = exomemPaddleDunningDays();
      return renderExomemPaymentFailedEmail({
        billingUrl: exomemHomeUrl(publicBaseUrl),
        readOnlyUntil:
          days.value === null
            ? null
            : new Date(Date.parse(payload.graceStartedAt) + days.value * 86_400_000),
        timeZone,
        scheme: emailScheme,
        themeChoice,
      });
    },
  }),
  /** Email 05: the subscription ended. It holds while that ended period does. */
  subscription_ended: defineEmail({
    readPayload: (value): SubscriptionEndedPayload | null =>
      readShape(value, { cellId: "cellId", endedAt: "instant", reminderScheduled: "boolean" }),
    stillHolds: endedPeriodStillHolds,
    addressee: (context) => context.owner,
    render: ({ payload, context, timeZone, emailScheme, themeChoice, now, publicBaseUrl }) =>
      renderExomemSubscriptionEndedEmail({
        exportUrl: exportUrl(publicBaseUrl),
        supportUrl: supportUrl(publicBaseUrl),
        resubscribeUrl: exomemHomeUrl(publicBaseUrl),
        keptUntil: context.keptUntil,
        now,
        reminderScheduled: payload.reminderScheduled,
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /**
   * Email 06: a week before an ended Exomem is deleted. The week is counted
   * from the current kept-until date, which a later provider event can move:
   * a reminder that comes due early waits for it.
   */
  deletion_reminder: defineEmail({
    readPayload: (value): DeletionReminderPayload | null =>
      readShape(value, { cellId: "cellId", endedAt: "instant" }),
    stillHolds: async (tx, payload) => {
      const period = await endedPeriodStillHolds(tx, payload);
      if (!period) return null;
      const remindAt = deletionReminderAt(period.keptUntil);
      return period.checkedAt < remindAt ? new NotYet(remindAt) : period;
    },
    addressee: (context) => context.owner,
    render: ({ context, timeZone, emailScheme, themeChoice, now, publicBaseUrl }) =>
      renderExomemDeletionReminderEmail({
        exportUrl: exportUrl(publicBaseUrl),
        supportUrl: supportUrl(publicBaseUrl),
        resubscribeUrl: exomemHomeUrl(publicBaseUrl),
        keptUntil: context.keptUntil,
        now,
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /**
   * Email 07: the Exomem was deleted. It holds while the tenant is still
   * deleted by this deletion, the one whose `deleted_at` it names: a
   * re-admission, or a later deletion, cancels it. It says the vault, its
   * backups and its keys are gone, so it waits, without a deadline, until
   * cellctl has deleted every cell of the tenant
   * (`exomem_cloud_cell_deletion_finished`, migration 0068). The date it
   * gives is when cellctl finished: cellctl stops observing a deleted cell,
   * so the latest `observed_at` of the tenant's cells is that moment.
   */
  deleted: defineEmail({
    readPayload: (value): DeletedPayload | null =>
      readShape(value, { tenantId: "uuid", deletedAt: "instant" }),
    stillHolds: async (tx, payload): Promise<{ finishedAt: Date } | NotYet | null> => {
      const { rows } = await tx`
        /* exomem:email-deleted-still-deleted */
        SELECT count(*) FILTER (
                 WHERE NOT exomem_cloud_cell_deletion_finished(cell) OR cell.observed_at IS NULL
               )::int AS unfinished,
               max(cell.observed_at) AS finished_at,
               now() + (${DELETED_RECHECK_MINUTES} * interval '1 minute') AS recheck_at
        FROM exomem_tenants AS tenant
        JOIN exomem_cloud_cells AS cell ON cell.tenant_id = tenant.id
        WHERE tenant.id = ${payload.tenantId}::uuid
          AND tenant.status = 'deleted'
          AND tenant.deleted_at = ${payload.deletedAt}::timestamptz
        GROUP BY tenant.id
      `;
      const row = rows[0] as
        | { unfinished: number; finished_at: Date | string | null; recheck_at: Date | string }
        | undefined;
      if (!row) return null;
      if (row.unfinished > 0 || row.finished_at === null)
        return new NotYet(new Date(row.recheck_at));
      return { finishedAt: new Date(row.finished_at) };
    },
    render: ({ context, timeZone, emailScheme, themeChoice, now }) =>
      renderExomemDeletedEmail({
        deletedAt: context.finishedAt,
        now,
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /** Email 02: a standard operator invitation. */
  invitation: defineEmail({
    readPayload: readStartLinkPayload,
    stillHolds: async (tx, payload) => {
      const invitation = await usableInvitation(tx, payload);
      return invitation?.kind === "standard" ? invitation : null;
    },
    render: (input) =>
      renderExomemInviteEmail({
        accessUrl: invitationUrl(input),
        expiresAt: new Date(input.payload.expiresAt),
        email: input.context.email,
        now: input.now,
        timeZone: input.context.timeZone ?? input.timeZone,
        scheme: input.context.emailScheme ?? input.emailScheme,
        themeChoice: input.context.themeChoice ?? input.themeChoice,
      }),
    afterSent: markStartLinkDelivered,
    afterFailed: revokeUndeliveredStartLink,
  }),
  /** Email 09: a friend invitation, with the prices Paddle previewed when it was issued. */
  friend_invitation: defineEmail({
    readPayload: readFriendInvitationPayload,
    stillHolds: (tx, payload) => namedInvitation(tx, payload, "friend"),
    render: ({ payload, context, timeZone, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemFriendInvitationEmail({
        acceptUrl: invitationUrl({ publicBaseUrl, payload }),
        inviterName: context.inviterName,
        note: context.note,
        inviteeEmail: context.email,
        expiresAt: new Date(payload.expiresAt),
        timeZone: context.timeZone ?? timeZone,
        scheme: context.emailScheme ?? emailScheme,
        themeChoice: context.themeChoice ?? themeChoice,
        usualPrice: { amount: payload.usualAmount, currencyCode: payload.usualCurrency },
        friendPrice: { amount: payload.friendAmount, currencyCode: payload.friendCurrency },
      }),
    afterSent: markStartLinkDelivered,
    afterFailed: revokeUndeliveredStartLink,
  }),
  /** Email 10: a covered (complimentary) invitation. */
  covered_invitation: defineEmail({
    readPayload: readStartLinkPayload,
    stillHolds: (tx, payload) => namedInvitation(tx, payload, "covered"),
    render: ({ payload, context, timeZone, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemCoveredInvitationEmail({
        acceptUrl: invitationUrl({ publicBaseUrl, payload }),
        inviterName: context.inviterName,
        note: context.note,
        inviteeEmail: context.email,
        expiresAt: new Date(payload.expiresAt),
        timeZone: context.timeZone ?? timeZone,
        scheme: context.emailScheme ?? emailScheme,
        themeChoice: context.themeChoice ?? themeChoice,
      }),
    afterSent: markStartLinkDelivered,
    afterFailed: revokeUndeliveredStartLink,
  }),
  /** Email 11: the one reminder before an unused friend invitation ends. */
  invitation_reminder: defineEmail({
    readPayload: readStartLinkPayload,
    stillHolds: (tx, payload) => namedInvitation(tx, payload, "friend"),
    render: ({ payload, context, timeZone, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemInvitationReminderEmail({
        acceptUrl: invitationUrl({ publicBaseUrl, payload }),
        inviterName: context.inviterName,
        expiresAt: new Date(payload.expiresAt),
        leadDays: INVITATION_REMINDER_LEAD_DAYS,
        timeZone: context.timeZone ?? timeZone,
        scheme: context.emailScheme ?? emailScheme,
        themeChoice: context.themeChoice ?? themeChoice,
      }),
  }),
  /** Email 12, to the inviter: the friend invitation was used with the friend price. */
  invitation_used: defineEmail({
    readPayload: readInvitationNoticePayload,
    stillHolds: async (
      tx,
      payload
    ): Promise<{
      inviteeName: string;
      usedAt: Date;
      timeZone: string | null;
      emailScheme: ExomemEmailScheme | null;
      themeChoice?: ExomemThemeChoice | null;
    } | null> => {
      const { rows } = await tx`
        /* exomem:email-invitation-used */
        SELECT invitee_name, consumed_at, inviter_email::text AS inviter_email
        FROM exomem_invites
        WHERE id = ${payload.inviteId}::uuid
          AND kind = 'friend'
          AND consumed_at IS NOT NULL
          AND inviter_email IS NOT NULL
          AND invitee_name IS NOT NULL
      `;
      const row = rows[0] as
        | { invitee_name: string; consumed_at: Date | string; inviter_email: string }
        | undefined;
      return row
        ? {
            inviteeName: row.invitee_name,
            usedAt: new Date(row.consumed_at),
            ...(await accountPreferences(tx, row.inviter_email)),
          }
        : null;
    },
    render: ({ context, timeZone, emailScheme, themeChoice }) =>
      renderExomemInvitationUsedEmail({
        inviteeName: context.inviteeName,
        usedAt: context.usedAt,
        // No price is stored when the invitation is used; the row is left out.
        friendPrice: null,
        timeZone: context.timeZone ?? timeZone,
        scheme: context.emailScheme ?? emailScheme,
        themeChoice: context.themeChoice ?? themeChoice,
      }),
  }),
  /**
   * The app sign-out notice (notify-owner-of-app-signout): an app's last live
   * token family ended without the owner's action. The sweep claims and
   * enqueues it; at send time it still holds while the grant is unrevoked
   * (an owner disconnect revokes it), the account lives, no family is live
   * again (the owner reconnected) and the app's last use is recent.
   */
  app_signout: defineEmail({
    readPayload: (value) => readShape(value, { grantId: "uuid", familyId: "uuid" }),
    stillHolds: async (
      tx,
      payload
    ): Promise<{
      owner: ExomemEmailAddressee;
      displayName: string;
      displayNameSource: OAuthClientDisplayNameSource;
      endedAt: Date;
    } | null> => {
      // The marker is the durable record of the ending: the sweep may have
      // deleted the family row itself between enqueue and send, so the check
      // anchors on it, not the family. What still has to be true — the grant
      // lives (an owner disconnect revokes it), the account lives and is no
      // reviewer's, the app is still one Home would list, no family holds a
      // usable credential again (the app reconnected) and the last use is
      // still recent.
      const { rows } = await tx`
        /* exomem:email-app-signout-still-out */
        SELECT owner.email::text AS owner_email, tenant.time_zone, tenant.email_scheme, tenant.theme_choice,
               client.client_name, client.admission_mode, client.client_platform, client.redirect_uris,
               notice.ended_at::text AS ended_at
        FROM exomem_oauth_app_signout_notices AS notice
        JOIN exomem_oauth_grants AS oauth_grant
          ON oauth_grant.id = notice.grant_id AND oauth_grant.revoked_at IS NULL
        JOIN exomem_tenants AS tenant
          ON tenant.id = oauth_grant.tenant_id AND tenant.owner_user_id = oauth_grant.user_id
           AND tenant.status IN ('provisioning', 'active', 'suspended')
           AND tenant.deleted_at IS NULL
           AND NOT tenant.marketplace_reviewer_purpose
        JOIN exomem_users AS owner
          ON owner.id = tenant.owner_user_id AND owner.deleted_at IS NULL
        JOIN exomem_oauth_clients AS client
          ON client.id = oauth_grant.client_id AND client.admission_mode <> 'first_party'
        JOIN exomem_oauth_grant_usage AS app_use
          ON app_use.grant_id = oauth_grant.id
           AND app_use.last_used_at > now() - (${SIGNOUT_RECENT_USE_DAYS} * interval '1 day')
        WHERE notice.family_id = ${payload.familyId}::uuid
          AND notice.grant_id = ${payload.grantId}::uuid
          AND NOT EXISTS (
            SELECT 1
            FROM exomem_oauth_token_families AS sibling
            WHERE sibling.grant_id = notice.grant_id
              AND sibling.revoked_at IS NULL
              AND exomem_oauth_family_live_until(sibling.id) > now()
          )
      `;
      const row = rows[0] as
        | (OwnerRow & {
            client_name: string | null;
            admission_mode: string;
            client_platform: string | null;
            redirect_uris: string[];
            ended_at: string;
          })
        | undefined;
      if (!row) return null;
      // A pre-0034 client row can hold no nameable identity: no name, no
      // platform, an empty or unparseable redirect list. The email exists to
      // name the app — one it cannot name is cancelled, not wedged.
      let named: ReturnType<typeof oauthClientDisplayName>;
      try {
        named = oauthClientDisplayName(
          {
            clientName: row.client_name,
            admissionMode: row.admission_mode,
            platform: row.client_platform,
          },
          row.redirect_uris[0] ?? ""
        );
      } catch {
        return null;
      }
      return {
        owner: ownerOf(row),
        displayName: named.displayName,
        displayNameSource: named.displayNameSource,
        endedAt: new Date(row.ended_at),
      };
    },
    addressee: (context) => context.owner,
    render: ({ context, timeZone, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemAppSignoutEmail({
        homeUrl: exomemHomeUrl(publicBaseUrl),
        appName: context.displayName,
        appNameClaimed: displayNameClaimedByApp(context.displayNameSource),
        signedOutAt: context.endedAt,
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /** Email 13, to the inviter: the friend invitation ended unused. */
  invitation_ended: defineEmail({
    readPayload: readInvitationNoticePayload,
    stillHolds: async (
      tx,
      payload
    ): Promise<{
      inviteeName: string;
      issuedAt: Date;
      expiredAt: Date;
      emailScheme: ExomemEmailScheme | null;
      themeChoice?: ExomemThemeChoice | null;
    } | null> => {
      const { rows } = await tx`
        /* exomem:email-invitation-ended */
        SELECT invitee_name, created_at, expires_at, inviter_email::text AS inviter_email
        FROM exomem_invites
        WHERE id = ${payload.inviteId}::uuid
          AND kind = 'friend'
          AND consumed_at IS NULL
          AND revoked_at IS NULL
          AND expires_at <= now()
          AND inviter_email IS NOT NULL
          AND invitee_name IS NOT NULL
      `;
      const row = rows[0] as
        | {
            invitee_name: string;
            created_at: Date | string;
            expires_at: Date | string;
            inviter_email: string;
          }
        | undefined;
      return row
        ? {
            inviteeName: row.invitee_name,
            issuedAt: new Date(row.created_at),
            expiredAt: new Date(row.expires_at),
            ...(await accountPreferences(tx, row.inviter_email)),
          }
        : null;
    },
    render: ({ context, emailScheme, themeChoice }) =>
      renderExomemInvitationEndedEmail({
        inviteeName: context.inviteeName,
        issuedAt: context.issuedAt,
        expiredAt: context.expiredAt,
        scheme: context.emailScheme ?? emailScheme,
        themeChoice: context.themeChoice ?? themeChoice,
      }),
  }),
  /**
   * Announces planned maintenance a notice declared. `claimedLast`: a fan-out
   * queues one per owner at once, and it must not delay a person's own mail.
   */
  maintenance_scheduled: defineEmail({
    readPayload: readServiceNoticePayload,
    stillHolds: maintenanceStillScheduled,
    addressee: (context) => context.owner,
    claimedLast: true,
    render: ({ context, timeZone, emailScheme, themeChoice }) =>
      renderExomemMaintenanceScheduledEmail({
        summary: context.summary,
        startsAt: context.startsAt,
        endsAt: context.endsAt as Date,
        statusUrl: statusPageUrl(),
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /** Says an incident the operator resolved is over. `claimedLast` for the same reason. */
  incident_resolved: defineEmail({
    readPayload: readServiceNoticePayload,
    stillHolds: incidentStillResolved,
    addressee: (context) => context.owner,
    claimedLast: true,
    render: ({ context, timeZone, emailScheme, themeChoice }) =>
      renderExomemIncidentResolvedEmail({
        summary: context.summary,
        startedAt: context.startsAt,
        resolvedAt: context.resolvedAt as Date,
        statusUrl: statusPageUrl(),
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /**
   * A change to how the account signs in (decision 12 of `add-sign-in-passkeys`), queued in the
   * change's transaction. It goes to the address the account held when the change queued — a later
   * email change cannot move the warning — and only while the account lives.
   */
  /**
   * A tenant-lock fact the owner must hear about. Like the sign-in factor notice it goes only
   * while the account lives; the fact itself is already committed in the transaction that queued it.
   */
  tenant_lock_notice: defineEmail({
    readPayload: readTenantLockNoticePayload,
    stillHolds: async (tx, payload): Promise<{ owner: ExomemEmailAddressee } | null> => {
      const owner = await liveOwnerOf(tx, (payload as TenantLockNoticePayload).tenantId);
      return owner ? { owner } : null;
    },
    addressee: (context) => (context as { owner: ExomemEmailAddressee }).owner,
    render: ({ payload, emailScheme, themeChoice, timeZone, publicBaseUrl }) => {
      const notice = payload as TenantLockNoticePayload;
      return renderExomemTenantLockNoticeEmail({
        change: notice.change,
        operation: notice.operation,
        occurredAt: new Date(notice.occurredAt),
        retryAt: notice.retryAt ? new Date(notice.retryAt) : null,
        homeUrl: exomemHomeUrl(publicBaseUrl),
        timeZone,
        scheme: emailScheme,
        themeChoice,
      });
    },
  }),
  sign_in_factor_notice: defineEmail({
    readPayload: readSignInFactorNoticePayload,
    stillHolds: async (tx, payload): Promise<{ disconnected: DisconnectedApps | null } | null> => {
      const owner = await liveOwnerOf(tx, payload.tenantId);
      if (!owner) return null;
      // Read at send time: the recovery committed with the notice, so its grants are revoked by now.
      const disconnected =
        payload.change === "recovered"
          ? await appsDisconnectedByRecovery(tx, payload.tenantId)
          : null;
      return { disconnected };
    },
    render: ({ payload, context, emailScheme, themeChoice, timeZone, publicBaseUrl }) =>
      renderExomemSignInFactorNoticeEmail({
        change: payload.change,
        factorName: payload.factorName,
        firstFactor: payload.firstFactor,
        disconnectedApps: context.disconnected
          ? {
              names: context.disconnected.apps.map((app) => app.name),
              more: context.disconnected.more,
            }
          : null,
        occurredAt: new Date(payload.occurredAt),
        homeUrl: exomemHomeUrl(publicBaseUrl),
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /**
   * A sign-in from a browser that the account has no record of, queued in the sign-in's transaction
   * (`recorded-browsers.ts`). It goes to the address of that moment, so a stranger who changes the
   * address cannot move the warning, and only while the account lives.
   */
  new_browser_sign_in: defineEmail({
    readPayload: readNewBrowserSignInPayload,
    stillHolds: async (tx, payload): Promise<{ hasFactor: boolean } | null> => {
      if (!(await liveOwnerOf(tx, payload.tenantId))) return null;
      // Read at send time: a factor that the stranger added after the sign-in counts too.
      const factors = await readOwnerFactorState(tx, payload.tenantId);
      return { hasFactor: factors?.hasFactor === true };
    },
    render: ({ payload, context, emailScheme, themeChoice, timeZone, publicBaseUrl }) =>
      renderExomemNewBrowserEmail({
        browser: payload.browser,
        at: new Date(payload.at),
        further: payload.further,
        hasFactor: context.hasFactor,
        homeUrl: exomemHomeUrl(publicBaseUrl),
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /**
   * Decision 8's email check: the code of one check, derived at send time from the check's stored
   * digest, so no row holds it. It is sent only while the check is open and its session lives.
   */
  session_email_check: defineEmail({
    readPayload: (value) => readShape(value, { checkId: "uuid" }),
    stillHolds: async (
      tx,
      payload
    ): Promise<{ owner: ExomemEmailAddressee; code: string; expiresAt: Date } | null> => {
      const { rows } = await tx`
        /* exomem:email-session-check-open */
        SELECT owner.email::text AS owner_email, tenant.time_zone, tenant.email_scheme, tenant.theme_choice,
               email_check.code_digest, email_check.expires_at
        FROM exomem_session_email_checks AS email_check
        LEFT JOIN exomem_sessions AS session
          ON session.id = email_check.session_id AND session.revoked_at IS NULL AND session.expires_at > now()
        LEFT JOIN exomem_recovery_sessions AS recovery
          ON recovery.id = email_check.recovery_session_id AND recovery.revoked_at IS NULL
         AND recovery.expires_at > now()
        JOIN exomem_tenants AS tenant
          ON tenant.id = COALESCE(session.tenant_id, recovery.tenant_id)
         AND tenant.status IN ('provisioning', 'active', 'suspended') AND tenant.deleted_at IS NULL
        JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id AND owner.deleted_at IS NULL
        WHERE email_check.id = ${payload.checkId}::uuid
          AND email_check.passed_at IS NULL AND email_check.expires_at > now()
          AND email_check.tries < ${SESSION_EMAIL_CHECK_MAX_TRIES}
      `;
      const row = rows[0] as (OwnerRow & { code_digest: Buffer; expires_at: Date }) | undefined;
      if (!row) return null;
      return {
        owner: ownerOf(row),
        code: signInCodeForTokenDigest(row.code_digest, "email_check"),
        expiresAt: new Date(row.expires_at),
      };
    },
    addressee: (context) => context.owner,
    render: ({ context, now, timeZone, emailScheme, themeChoice }) =>
      renderExomemSessionEmailCheckEmail({
        code: context.code,
        expiresAt: context.expiresAt,
        now,
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /**
   * The sign-in reset's start warning (add-sign-in-reset decision 2): like the reminder and the
   * due notice it carries no link — it shows the bare `/exomem/reset` address as text — sent
   * while its reset still waits.
   */
  sign_in_reset_started: defineEmail({
    readPayload: readSignInResetStartedPayload,
    stillHolds: async (tx, payload): Promise<ResetEmailContext | null> => {
      const context = await resetForEmail(tx, payload.resetId, payload.tenantId);
      return context?.reset.state === "waiting" ? context : null;
    },
    addressee: (context) => context.owner,
    render: ({ payload, timeZone, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemSignInResetStartedEmail({
        requestedAt: new Date(payload.requestedAt),
        dueAt: new Date(payload.dueAt),
        cancelUrl: exomemPageUrl(publicBaseUrl, "/exomem/reset").toString(),
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /** A day before the reset is due, while it still waits — same cancel link as the start's. */
  sign_in_reset_reminder: defineEmail({
    readPayload: readSignInResetPayload,
    stillHolds: async (tx, payload): Promise<ResetEmailContext | null> => {
      const context = await resetForEmail(tx, payload.resetId, payload.tenantId);
      return context?.reset.state === "waiting" ? context : null;
    },
    addressee: (context) => context.owner,
    render: ({ context, timeZone, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemSignInResetReminderEmail({
        dueAt: context.reset.due_at,
        cancelUrl: exomemPageUrl(publicBaseUrl, "/exomem/reset").toString(),
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /** At the due time, while it still waits — same cancel link as the start's. */
  sign_in_reset_due: defineEmail({
    readPayload: readSignInResetPayload,
    stillHolds: async (tx, payload): Promise<ResetEmailContext | null> => {
      const context = await resetForEmail(tx, payload.resetId, payload.tenantId);
      return context?.reset.state === "waiting" ? context : null;
    },
    addressee: (context) => context.owner,
    render: ({ context, timeZone, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemSignInResetDueEmail({
        closesAt: context.reset.closes_at,
        cancelUrl: exomemPageUrl(publicBaseUrl, "/exomem/reset").toString(),
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /** A reset cancelled — whichever path took it there. */
  sign_in_reset_cancelled: defineEmail({
    readPayload: readSignInResetPayload,
    stillHolds: async (tx, payload): Promise<ResetEmailContext | null> => {
      const context = await resetForEmail(tx, payload.resetId, payload.tenantId);
      return context?.reset.state === "cancelled" ? context : null;
    },
    addressee: (context) => context.owner,
    render: ({ context, timeZone, emailScheme, themeChoice }) =>
      renderExomemSignInResetCancelledEmail({
        ownerProved: context.reset.owner_proved,
        recoveryCancelled: context.reset.cancel_reason === "recovery",
        requestedAt: context.reset.requested_at,
        // The block's trigger set `sign_in_reset_blocked_at` to this cancel's `ended_at`.
        blockedUntil:
          context.reset.owner_proved && context.reset.ended_at
            ? new Date(context.reset.ended_at.getTime() + SIGN_IN_RESET_BLOCK_MS)
            : undefined,
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /** A reset whose finish window closed unfinished. */
  sign_in_reset_expired: defineEmail({
    readPayload: readSignInResetPayload,
    stillHolds: async (tx, payload): Promise<ResetEmailContext | null> => {
      const context = await resetForEmail(tx, payload.resetId, payload.tenantId);
      return context?.reset.state === "expired" ? context : null;
    },
    addressee: (context) => context.owner,
    render: ({ context, timeZone, emailScheme, themeChoice }) =>
      renderExomemSignInResetExpiredEmail({
        requestedAt: context.reset.requested_at,
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /** A reset that finished: what it removed, and the apps to connect again. */
  sign_in_reset_finished: defineEmail({
    readPayload: readSignInResetPayload,
    stillHolds: async (
      tx,
      payload
    ): Promise<{
      owner: ExomemEmailAddressee;
      reset: ResetEmailContext["reset"];
      disconnected: DisconnectedApps | null;
    } | null> => {
      const context = await resetForEmail(tx, payload.resetId, payload.tenantId);
      if (context?.reset.state !== "finished") return null;
      const disconnected = await appsDisconnectedByRecovery(tx, payload.tenantId);
      return { ...context, disconnected };
    },
    addressee: (context) => context.owner,
    render: ({ context, timeZone, emailScheme, themeChoice, publicBaseUrl }) =>
      renderExomemSignInResetFinishedEmail({
        disconnectedApps: context.disconnected
          ? {
              names: context.disconnected.apps.map((app) => app.name),
              more: context.disconnected.more,
            }
          : null,
        homeUrl: exomemHomeUrl(publicBaseUrl),
        timeZone,
        scheme: emailScheme,
        themeChoice,
      }),
  }),
  /**
   * The monthly What's new digest (`send-monthly-whats-new-digest`). Bulk mail
   * that nobody waits for, so `lowestPriority`: every other kind, the health
   * canary's waitlist emails included, is claimed first. It holds while the
   * owner's setting is on and the month still sends (`whatsNewDigestStillHolds`).
   * A refused send is retried, like the other kinds with an owner's address.
   */
  whats_new_digest: defineEmail({
    readPayload: readWhatsNewDigestPayload,
    stillHolds: whatsNewDigestStillHolds,
    addressee: (context) => context.owner,
    lowestPriority: true,
    render: ({ payload, context, emailScheme, themeChoice, publicBaseUrl }) =>
      renderWhatsNewDigest({ payload, context, emailScheme, themeChoice, publicBaseUrl }),
  }),
};
export type ExomemEmailKind = keyof typeof EXOMEM_EMAILS;
/** Every kind the outbox can send; `exomem_email_outbox_kind_check` must allow exactly these. */
export const EXOMEM_EMAIL_KINDS = Object.keys(EXOMEM_EMAILS) as ExomemEmailKind[];

/**
 * The send tier a kind's rows carry (`exomem_email_outbox.send_tier`): 0 for
 * every kind without a tier of its own, 1 for `claimedLast` kinds, 2 for
 * `lowestPriority` kinds. It is set at insert, so the claim's ORDER BY reads an
 * index instead of sorting every pending row (migration 0098). The kind's
 * definition above is the one place that says which tier it belongs to.
 */
export function exomemEmailSendTier(kind: ExomemEmailKind): 0 | 1 | 2 {
  const definition: Pick<AnyDefinition, "claimedLast" | "lowestPriority"> = EXOMEM_EMAILS[kind];
  return definition.lowestPriority ? 2 : definition.claimedLast ? 1 : 0;
}

type PayloadOf<K extends ExomemEmailKind> = NonNullable<
  ReturnType<(typeof EXOMEM_EMAILS)[K]["readPayload"]>
>;

export type EnqueueExomemEmailInput<K extends ExomemEmailKind> = {
  kind: K;
  dedupeKey: string;
  recipient: string;
  recipientTimeZone: string | null;
  recipientEmailScheme: ExomemEmailScheme | null;
  recipientThemeChoice?: ExomemThemeChoice | null;
  /** The account the email is about, so account deletion removes it whatever its address. */
  tenantId?: string;
  payload: PayloadOf<K>;
  notBefore?: Date;
  expiresAt?: Date;
};

/**
 * The encrypted payload column for one email, as JSON. For an enqueue that
 * one SQL statement makes together with its fact (the Paddle projection).
 */
export function sealExomemEmailPayload<K extends ExomemEmailKind>(
  _kind: K,
  payload: PayloadOf<K>
): string {
  return JSON.stringify(encryptSecret(JSON.stringify(payload)));
}

/**
 * Writes emails inside the caller's transaction, in one statement whatever
 * their number. Returns the ids of the rows it wrote: an email whose dedupe
 * key already exists is left out, so a repeat changes nothing.
 */
export async function enqueueExomemEmails<K extends ExomemEmailKind>(
  tx: ExomemSql,
  inputs: readonly EnqueueExomemEmailInput<K>[]
): Promise<string[]> {
  if (inputs.length === 0) return [];
  const { rows } = await tx`
    /* exomem:enqueue-email */
    INSERT INTO exomem_email_outbox (
      kind, send_tier, dedupe_key, recipient, recipient_time_zone, recipient_email_scheme, recipient_theme_choice,
      tenant_id, payload_ciphertext, not_before, due_at, expires_at
    )
    SELECT item.kind, item.send_tier, item.dedupe_key, item.recipient, item.time_zone, item.email_scheme,
           item.theme_choice, item.tenant_id, item.payload::jsonb, COALESCE(item.not_before, now()),
           COALESCE(item.not_before, now()), item.expires_at
    FROM unnest(
      ${inputs.map((input) => input.kind)}::text[],
      ${inputs.map((input) => exomemEmailSendTier(input.kind))}::smallint[],
      ${inputs.map((input) => input.dedupeKey)}::text[],
      ${inputs.map((input) => input.recipient)}::text[],
      ${inputs.map((input) => input.recipientTimeZone)}::text[],
      ${inputs.map((input) => input.recipientEmailScheme)}::text[],
      ${inputs.map((input) => input.recipientThemeChoice ?? null)}::text[],
      ${inputs.map((input) => input.tenantId ?? null)}::uuid[],
      ${inputs.map((input) => sealExomemEmailPayload(input.kind, input.payload))}::text[],
      ${inputs.map((input) => input.notBefore?.toISOString() ?? null)}::timestamptz[],
      ${inputs.map((input) => input.expiresAt?.toISOString() ?? null)}::timestamptz[]
    ) AS item(kind, send_tier, dedupe_key, recipient, time_zone, email_scheme, theme_choice, tenant_id,
              payload, not_before, expires_at)
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id
  `;
  return rows.map((row) => String(row.id));
}

/**
 * Writes one email inside the caller's transaction. Returns the new row's id,
 * which a request hands to `dispatchQueuedEmailsSoon` once its transaction
 * commits, or `null` when an email with this dedupe key already exists, so a
 * repeat changes nothing.
 */
export async function enqueueExomemEmail<K extends ExomemEmailKind>(
  tx: ExomemSql,
  input: EnqueueExomemEmailInput<K>
): Promise<string | null> {
  const [id] = await enqueueExomemEmails(tx, [input]);
  return id ?? null;
}

type AnyDefinition = EmailDefinition<unknown, unknown>;

type LeasedEmail = {
  id: string;
  kind: string;
  recipient: string;
  timeZone: string | null;
  emailScheme: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
  definition: AnyDefinition;
  payload: unknown;
  context: unknown;
};

type ClaimResult =
  | { outcome: "leased"; email: LeasedEmail }
  /** `errorCode` is the settle code of a row that was cancelled or failed without a send. */
  | { outcome: "cancelled" | "failed"; kind: string; errorCode: string }
  | { outcome: "deferred" };

export type ExomemEmailDrainDependencies = {
  now: () => Date;
  newLeaseOwner: () => string;
  publicBaseUrl: string;
  decrypt: (envelope: SecretEnvelope) => string;
  sendEmail: typeof sendTransactionalEmail;
};

function defaults(): ExomemEmailDrainDependencies {
  return {
    now: () => new Date(),
    newLeaseOwner: randomUUID,
    publicBaseUrl: exomemPublicBaseUrlFromEnv(),
    decrypt: (envelope) => decryptSecret(envelope).reveal(),
    sendEmail: sendTransactionalEmail,
  };
}

async function settleWithoutSending(
  tx: ExomemSql,
  id: string,
  state: "cancelled" | "failed",
  errorCode: string
): Promise<void> {
  await tx`
    /* exomem:settle-email-unsent */
    UPDATE exomem_email_outbox
    SET state = ${state},
        payload_ciphertext = NULL,
        lease_owner = NULL,
        lease_expires_at = NULL,
        last_error_code = ${errorCode},
        updated_at = now()
    WHERE id = ${id}::uuid
  `;
}

type OutboxRow = {
  id: string;
  kind: string;
  recipient: string;
  recipient_time_zone: string | null;
  recipient_email_scheme: ExomemEmailScheme | null;
  recipient_theme_choice: ExomemThemeChoice | null;
  payload_ciphertext: SecretEnvelope | string;
  expired: boolean;
};

/**
 * The row the drain takes next, in three tiers: every other kind first, then
 * anyone's flood of `claimedLast` kinds, then the `lowestPriority` bulk mail.
 * Within a tier the order is the one the outbox always had, `not_before` then
 * `created_at`. The ORDER BY is the columns of `exomem_email_outbox_claim_idx`,
 * so the claim stops at the first ready row however many digests wait. A row
 * under a live lease is not ready, so a row that a request is sending is not
 * the drain's until its lease ends.
 */
async function selectNextRow(tx: ExomemSql): Promise<OutboxRow | undefined> {
  const { rows } = await tx`
    /* exomem:claim-email */
    SELECT id, kind, recipient::text AS recipient, recipient_time_zone, recipient_email_scheme, recipient_theme_choice,
           payload_ciphertext, (expires_at IS NOT NULL AND expires_at <= now()) AS expired
    FROM exomem_email_outbox
    WHERE (state = 'pending' AND not_before <= now())
       OR (state = 'leased' AND lease_expires_at <= now())
    ORDER BY send_tier, not_before, created_at
    FOR UPDATE SKIP LOCKED
    LIMIT 1
  `;
  return rows[0] as OutboxRow | undefined;
}

/**
 * One named row, under the same readiness rule as `selectNextRow`. It is its
 * own statement so the drain's query, which scans by readiness, keeps its plan.
 */
async function selectRowById(tx: ExomemSql, id: string): Promise<OutboxRow | undefined> {
  const { rows } = await tx`
    /* exomem:claim-email-by-id */
    SELECT id, kind, recipient::text AS recipient, recipient_time_zone, recipient_email_scheme, recipient_theme_choice,
           payload_ciphertext, (expires_at IS NOT NULL AND expires_at <= now()) AS expired
    FROM exomem_email_outbox
    WHERE id = ${id}::uuid
      AND ((state = 'pending' AND not_before <= now())
        OR (state = 'leased' AND lease_expires_at <= now()))
    FOR UPDATE SKIP LOCKED
  `;
  return rows[0] as OutboxRow | undefined;
}

/**
 * Claims one ready row, the next in line or the one named, under a lease. The
 * kind re-checks its fact here, in the claim's transaction.
 */
async function claimEmail(
  leaseOwner: string,
  decrypt: ExomemEmailDrainDependencies["decrypt"],
  emailId?: string
): Promise<ClaimResult | null> {
  return withExomemTransaction(async (tx) => {
    const row = emailId === undefined ? await selectNextRow(tx) : await selectRowById(tx, emailId);
    if (!row) return null;

    const definition = (EXOMEM_EMAILS as unknown as Record<string, AnyDefinition | undefined>)[
      row.kind
    ];
    if (!definition) {
      await settleWithoutSending(tx, row.id, "failed", "EMAIL_KIND_UNREGISTERED");
      return { outcome: "failed", kind: row.kind, errorCode: "EMAIL_KIND_UNREGISTERED" };
    }
    let payload: unknown = null;
    try {
      const envelope =
        typeof row.payload_ciphertext === "string"
          ? (JSON.parse(row.payload_ciphertext) as SecretEnvelope)
          : row.payload_ciphertext;
      const value = JSON.parse(decrypt(envelope)) as unknown;
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        payload = definition.readPayload(value as Record<string, unknown>);
      }
    } catch {
      payload = null;
    }
    if (payload === null) {
      await settleWithoutSending(tx, row.id, "failed", "EMAIL_PAYLOAD_INVALID");
      return { outcome: "failed", kind: row.kind, errorCode: "EMAIL_PAYLOAD_INVALID" };
    }

    const context = await definition.stillHolds(tx, payload);
    if (context === null) {
      await settleWithoutSending(tx, row.id, "cancelled", "EMAIL_PRECONDITION_GONE");
      return { outcome: "cancelled", kind: row.kind, errorCode: "EMAIL_PRECONDITION_GONE" };
    }
    if (context instanceof Unusable) {
      await settleWithoutSending(tx, row.id, "failed", context.errorCode);
      await definition.afterFailed?.(tx, payload, context.errorCode);
      return { outcome: "failed", kind: row.kind, errorCode: context.errorCode };
    }
    if (row.expired) {
      await settleWithoutSending(tx, row.id, "failed", "EMAIL_EXPIRED");
      await definition.afterFailed?.(tx, payload, "EMAIL_EXPIRED");
      return { outcome: "failed", kind: row.kind, errorCode: "EMAIL_EXPIRED" };
    }
    if (context instanceof NotYet) {
      // A deferral is a planned wait, so due_at moves with not_before and it is not queue time.
      // A provider-outage retry is queue time: its update leaves due_at alone.
      await tx`
        /* exomem:defer-email */
        UPDATE exomem_email_outbox
        SET state = 'pending',
            not_before = ${context.until.toISOString()}::timestamptz,
            due_at = ${context.until.toISOString()}::timestamptz,
            lease_owner = NULL,
            lease_expires_at = NULL,
            updated_at = now()
        WHERE id = ${row.id}::uuid
      `;
      return { outcome: "deferred" };
    }

    const to = definition.addressee?.(context) ?? {
      email: row.recipient,
      timeZone: row.recipient_time_zone,
      emailScheme: row.recipient_email_scheme,
      themeChoice: row.recipient_theme_choice,
    };
    // The row records where this attempt went, so support and account
    // deletion find it under the address that received it.
    await tx`
      /* exomem:lease-email */
      UPDATE exomem_email_outbox
      SET state = 'leased',
          attempts = attempts + 1,
          recipient = ${to.email},
          recipient_time_zone = ${to.timeZone},
          recipient_email_scheme = ${to.emailScheme},
          recipient_theme_choice = ${to.themeChoice ?? null},
          lease_owner = ${leaseOwner}::uuid,
          lease_expires_at = now() + (${LEASE_SECONDS} * interval '1 second'),
          updated_at = now()
      WHERE id = ${row.id}::uuid
    `;
    return {
      outcome: "leased",
      email: {
        id: row.id,
        kind: row.kind,
        recipient: to.email,
        timeZone: to.timeZone,
        emailScheme: to.emailScheme,
        themeChoice: to.themeChoice ?? null,
        definition,
        payload,
        context,
      },
    };
  });
}

/** What a recorded provider acceptance cost: its send attempts, and milliseconds from first due to accepted. */
type EmailAccepted = { attempts: number; queueMs: number };

async function markEmailSent(
  email: LeasedEmail,
  leaseOwner: string,
  providerMessageId: string | null
): Promise<EmailAccepted | null> {
  return withExomemTransaction(async (tx) => {
    const { rows } = await tx`
      /* exomem:mark-email-sent */
      UPDATE exomem_email_outbox
      SET state = 'sent',
          payload_ciphertext = NULL,
          lease_owner = NULL,
          lease_expires_at = NULL,
          last_error_code = NULL,
          provider_message_id = ${providerMessageId},
          sent_at = now(),
          updated_at = now()
      WHERE id = ${email.id}::uuid AND state = 'leased' AND lease_owner = ${leaseOwner}::uuid
      RETURNING attempts,
                GREATEST(0, floor(extract(epoch FROM (now() - COALESCE(due_at, created_at))) * 1000))::bigint AS queue_ms
    `;
    if (rows.length !== 1) return null;
    await email.definition.afterSent?.(tx, email.payload);
    return { attempts: Number(rows[0]!.attempts), queueMs: Number(rows[0]!.queue_ms) };
  });
}

async function releaseEmail(
  email: LeasedEmail,
  leaseOwner: string,
  errorCode: string,
  terminal: boolean
): Promise<"retry" | "failed" | "lost"> {
  return withExomemTransaction(async (tx) => {
    const { rows } = await tx`
      /* exomem:lock-leased-email */
      SELECT attempts,
             expires_at IS NULL AS no_deadline,
             (expires_at IS NOT NULL
               AND expires_at <= now() + LEAST(power(2, attempts - 1), ${MAX_BACKOFF_MINUTES})
                                         * interval '1 minute') AS expires_before_retry
      FROM exomem_email_outbox
      WHERE id = ${email.id}::uuid AND state = 'leased' AND lease_owner = ${leaseOwner}::uuid
      FOR UPDATE
    `;
    const row = rows[0] as
      | { attempts: number; no_deadline: boolean; expires_before_retry: boolean }
      | undefined;
    if (!row) return "lost";
    const outOfAttempts = row.no_deadline && Number(row.attempts) >= MAX_ATTEMPTS_WITHOUT_DEADLINE;
    if (terminal || row.expires_before_retry || outOfAttempts) {
      await settleWithoutSending(tx, email.id, "failed", errorCode);
      await email.definition.afterFailed?.(tx, email.payload, errorCode);
      return "failed";
    }
    await tx`
      /* exomem:retry-email */
      UPDATE exomem_email_outbox
      SET state = 'pending',
          not_before = now() + LEAST(power(2, attempts - 1), ${MAX_BACKOFF_MINUTES}) * interval '1 minute',
          lease_owner = NULL,
          lease_expires_at = NULL,
          last_error_code = ${errorCode},
          updated_at = now()
      WHERE id = ${email.id}::uuid
    `;
    return "retry";
  });
}

/**
 * Deletes, for account deletion, every outbox row about the account and every
 * row addressed to its owner's current email. The account's rows go whatever
 * address they went to; pending rows go too: nothing is sent for an account
 * that is gone.
 */
export async function scrubExomemEmailsFor(
  tx: ExomemSql,
  account: { tenantId: string; email: string | null }
): Promise<number> {
  const { rows } = await tx`
    /* exomem:scrub-emails-for-account */
    DELETE FROM exomem_email_outbox
    WHERE tenant_id = ${account.tenantId}::uuid
       OR recipient = ${account.email}::citext
    RETURNING id
  `;
  return rows.length;
}

/**
 * Clears the recipient, their time zone and their email scheme from rows
 * settled more than 30 days ago, in bounded batches. Their payload is already gone; the row and
 * its dedupe key stay, so the same fact still cannot send twice.
 */
export async function clearSettledEmailRecipients(limit = 500): Promise<number> {
  const { rows } = await executeExomemSql`
    /* exomem:clear-settled-email-recipients */
    WITH settled AS (
      SELECT id FROM exomem_email_outbox
      WHERE recipient IS NOT NULL
        AND state IN ('sent', 'failed', 'cancelled')
        AND updated_at < now() - (${SETTLED_RECIPIENT_RETENTION_DAYS} * interval '1 day')
      ORDER BY updated_at
      LIMIT ${Math.max(1, Math.min(Math.floor(limit), 5_000))}
    )
    UPDATE exomem_email_outbox AS outbox
    SET recipient = NULL, recipient_time_zone = NULL, recipient_email_scheme = NULL, recipient_theme_choice = NULL,
        payload_ciphertext = NULL
    FROM settled
    WHERE outbox.id = settled.id
    RETURNING outbox.id
  `;
  return rows.length;
}

/**
 * Whether the provider refused the request itself: the request-content
 * statuses of RFC 9110 (400, 413, 422). Such a refusal fails a
 * `failsWhenRefused` email at once, so a flood of refused waitlist emails
 * does not retry for a day; every other answer, and every other kind, is
 * retried until the row's deadline. A refusal can also be our own account's
 * fault, such as an unvalidated sender: then a waiting person gets no
 * waitlist email but keeps their place, and no start link or invitation is
 * revoked.
 */
function providerRefusedRequest(status: number | undefined): boolean {
  return status === 400 || status === 413 || status === 422;
}

export type ExomemEmailDrainResult = {
  recipientsCleared: number;
  /** Provider events deleted for being more than 30 days old; `null` when that pass failed. */
  providerEventsPruned: number | null;
  /** Emails 03 queued this tick; `null` when that pass failed. */
  readyEnqueued: number | null;
  /** Service notice emails queued this tick; `null` when that pass failed. */
  serviceNoticeEnqueued: number | null;
  /** Monthly digest emails queued this tick; `null` when that pass failed. */
  whatsNewDigestEnqueued: number | null;
  claimed: number;
  sent: number;
  retryScheduled: number;
  failed: number;
  cancelled: number;
  /** Claimed, but the fact will hold only later: put back until then. */
  deferred: number;
  lost: number;
};

/** What became of one claimed row. `retry` leaves it pending, with its next attempt time. */
export type ExomemEmailDelivery =
  | "sent"
  | "retry"
  | "failed"
  | "cancelled"
  | "deferred"
  /** The lease ran out before the send was recorded: the row is the drain's again. */
  | "lost";

/** Logs, content-free, what became of one claimed row; the drain and a request's dispatch both end here. */
function reportEmailSettled(
  kind: string,
  settled: "accepted" | "retry" | "failed" | "cancelled",
  detail: { errorCode?: string; accepted?: EmailAccepted; requestId?: string }
): void {
  const base = { emailKind: kind, requestId: detail.requestId };
  if (settled === "accepted") {
    emitOperationalEvent(
      buildOperationalEvent({
        event: "access.email.accepted",
        outcome: "succeeded",
        ...base,
        ...detail.accepted,
      })
    );
  } else if (settled === "cancelled") {
    emitOperationalEvent(
      buildOperationalEvent({
        event: "access.email.cancelled",
        outcome: "denied",
        errorCode: detail.errorCode,
        ...base,
      })
    );
  } else {
    emitOperationalEvent(
      buildOperationalEvent({
        event: "access.email.delivery_failed",
        outcome: settled === "retry" ? "pending" : "failed",
        errorCode: detail.errorCode,
        ...base,
      })
    );
  }
}

/**
 * Renders, sends and settles one claim. The drain and `dispatchExomemEmail`
 * both end here, so a row has one send path, whoever claimed it.
 */
async function deliverClaim(
  claim: ClaimResult,
  leaseOwner: string,
  deps: ExomemEmailDrainDependencies,
  publicBaseUrl: string,
  requestId?: string
): Promise<ExomemEmailDelivery> {
  if (claim.outcome === "deferred") return claim.outcome;
  if (claim.outcome !== "leased") {
    reportEmailSettled(claim.kind, claim.outcome, { errorCode: claim.errorCode, requestId });
    return claim.outcome;
  }
  const email = claim.email;
  // A release that kept the row for a retry is `retry`; one that ended it is `failed`; a lost lease logs nothing.
  const released = async (errorCode: string, terminal: boolean): Promise<ExomemEmailDelivery> => {
    const state = await releaseEmail(email, leaseOwner, errorCode, terminal);
    if (state !== "lost") reportEmailSettled(email.kind, state, { errorCode, requestId });
    return state;
  };
  let rendered: RenderedOutboxEmail;
  try {
    rendered = await email.definition.render({
      payload: email.payload,
      context: email.context,
      timeZone: email.timeZone,
      emailScheme: email.emailScheme,
      themeChoice: email.themeChoice,
      now: deps.now(),
      publicBaseUrl,
    });
  } catch {
    return released("EMAIL_RENDER_FAILED", true);
  }
  let answer: SendTransactionalEmailResult | null = null;
  try {
    answer = await deps.sendEmail({
      to: email.recipient,
      ...EXOMEM_SENDER,
      // "Evermatter", or "<name> via Evermatter" when a person sent it; the address stays.
      senderName: rendered.senderName,
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
      headers: rendered.headers,
    });
  } catch {
    answer = null;
  }
  if (answer?.success) {
    const accepted = await markEmailSent(
      email,
      leaseOwner,
      normalizeProviderMessageId(answer.messageId)
    );
    if (!accepted) return "lost";
    reportEmailSettled(email.kind, "accepted", { accepted, requestId });
    return "sent";
  }
  const refused = providerRefusedRequest(answer?.status);
  const finalRefusal =
    refused && email.definition.failsWhenRefused === true && !email.definition.afterFailed;
  return released(refused ? "EMAIL_REFUSED" : "EMAIL_DELIVERY_UNAVAILABLE", finalRefusal);
}

/** One bounded pass over ready emails, at most 20 per tick. */
export async function drainExomemEmailOutbox(
  options: { maxMessages?: number; timeBudgetMs?: number } = {},
  dependencies?: Partial<ExomemEmailDrainDependencies>
): Promise<ExomemEmailDrainResult> {
  const deps = { ...defaults(), ...dependencies };
  const maxMessages = Math.max(
    1,
    Math.min(options.maxMessages ?? MAX_EMAILS_PER_TICK, MAX_EMAILS_PER_TICK)
  );
  const timeBudgetMs = Math.max(250, options.timeBudgetMs ?? 8_000);
  const started = Date.now();
  const leaseOwner = deps.newLeaseOwner();
  const publicBaseUrl = parseExomemPublicBaseUrl(deps.publicBaseUrl);
  const result: ExomemEmailDrainResult = {
    recipientsCleared: await clearSettledEmailRecipients(),
    // Housekeeping: its failure must not hold back queued mail either.
    providerEventsPruned: await pruneProviderEvents().catch(() => {
      console.error("exomem: provider event prune failed");
      return null;
    }),
    // Before the drain, so a cell that became ready since the last tick is
    // announced in this one. Its failure must not hold back queued mail.
    readyEnqueued: await enqueueReadyEmails().then(
      (ready) => ready.enqueued,
      () => {
        console.error("exomem: ready email pass failed");
        return null;
      }
    ),
    // Same place and same rule as the ready pass above.
    serviceNoticeEnqueued: await fanOutServiceNoticeEmails().then(
      (queued) => queued.enqueued,
      () => {
        console.error("exomem: service notice pass failed");
        return null;
      }
    ),
    // Same place and same rule: the digest's pass, a bounded page of owners a tick.
    whatsNewDigestEnqueued: await fanOutWhatsNewDigestEmails().then(
      (queued) => queued.enqueued,
      () => {
        console.error("exomem: what's new digest pass failed");
        return null;
      }
    ),
    claimed: 0,
    sent: 0,
    retryScheduled: 0,
    failed: 0,
    cancelled: 0,
    deferred: 0,
    lost: 0,
  };

  while (result.claimed < maxMessages && Date.now() - started < timeBudgetMs) {
    const claim = await claimEmail(leaseOwner, deps.decrypt);
    if (!claim) break;
    result.claimed += 1;
    const delivery = await deliverClaim(claim, leaseOwner, deps, publicBaseUrl);
    result[delivery === "retry" ? "retryScheduled" : delivery] += 1;
  }
  return result;
}

/**
 * Sends one queued row now, under the drain's own claim, lease, re-check,
 * render, send and retry code. `null` means the row was not ready to take: it
 * is already sent or settled, not yet due, or leased by another worker. A
 * failed send leaves the row pending with its retry time for the drain.
 */
export async function dispatchExomemEmail(
  emailId: string,
  dependencies?: Partial<ExomemEmailDrainDependencies>,
  requestId?: string
): Promise<ExomemEmailDelivery | null> {
  const deps = { ...defaults(), ...dependencies };
  const publicBaseUrl = parseExomemPublicBaseUrl(deps.publicBaseUrl);
  const leaseOwner = deps.newLeaseOwner();
  const claim = await claimEmail(leaseOwner, deps.decrypt, emailId);
  return claim ? deliverClaim(claim, leaseOwner, deps, publicBaseUrl, requestId) : null;
}

/**
 * Sends the rows a request just queued, once the transaction that wrote them
 * has committed, so a person who asked for an email has it in seconds. Pass
 * only rows that are due now. It never throws: the row is durable before this
 * runs, and the delivery job sends any row this one fails to send, so a failure
 * here is logged and costs one minute. The work runs after the response when
 * the caller is a request, and at once otherwise (a script or a test).
 */
export async function dispatchQueuedEmailsSoon(
  emailIds: readonly string[],
  options: { requestId?: string } = {},
  dependencies?: Partial<ExomemEmailDrainDependencies>
): Promise<void> {
  if (emailIds.length === 0) return;
  const dispatchOne = async (emailId: string): Promise<void> => {
    try {
      await dispatchExomemEmail(emailId, dependencies, options.requestId);
    } catch {
      emitOperationalEvent(
        buildOperationalEvent({
          event: "access.email.delivery_failed",
          outcome: "failed",
          errorCode: "INTERNAL_ERROR",
          requestId: options.requestId,
        })
      );
    }
  };
  const work = async (): Promise<void> => {
    await Promise.all(emailIds.map(dispatchOne));
  };
  try {
    after(work);
  } catch {
    await work();
  }
}
