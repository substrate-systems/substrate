/**
 * The account facts Home and the web journey show: plan, dates, support
 * reference, reviewer access end. Every value comes from stored data, or is
 * explicitly unknown with a reason the page can name. No value is invented.
 */

import { loadOwnerBillingAccount } from "./billing-account";
import { cloudCancelledKeptUntil } from "./cloud-lifecycle";
import { consentStep, type ConsentStep } from "./consent-state";
import { executeExomemSql, type ExomemSessionRow } from "./db";
import { exomemErrors } from "./errors";
import { known, unknown, type Known } from "./known";
import type { ExomemMoney } from "@/lib/exomem/money";
import { carriesFriendPrice } from "./paddle-friend-price";
import { monthlyUpdateEmailView, type MonthlyUpdateEmailView } from "./whats-new-digest/setting";
import { readExomemNextPaymentAmount } from "./paddle-billing";
import {
  exomemPaddleFriendDiscountId,
  exomemPaddleFriendPriceId,
  loadExomemPaddleConfig,
} from "./paddle-config";

export type ExomemAccountView = {
  kind: "owner" | "reviewer";
  email: string;
  timeZone: Known<string, "not_recorded">;
  /** Shown to the owner and quoted to support, as `EX-` and 4 to 8 characters. */
  supportReference: string;
  step: ConsentStep;
  plan: {
    source: "complimentary" | "paddle";
    name: Known<string, "complimentary" | "no_subscription" | "not_reported">;
    priceId: Known<string, "complimentary" | "no_subscription" | "not_reported">;
    friendPrice: {
      /** The tenant holds a friend offer, so its checkout charges the friend price. */
      offered: boolean;
      applied: boolean;
      /** Who gave the offer; null without one, or once the inviter's account is deleted. */
      inviterName: string | null;
    };
  };
  nextPaymentAt: Known<string, NoNextPayment | "not_reported">;
  /**
   * What the next payment charges, as Paddle previews it (cached up to 10
   * minutes); `unavailable` when Paddle did not answer.
   */
  nextPaymentAmount: Known<ExomemMoney, NoNextPayment | NextPaymentAmountUnknown>;
  readOnlyUntil: Known<
    string,
    | "complimentary"
    | "suspended"
    | "not_past_due"
    | "grace_start_unknown"
    | "dunning_window_unconfigured"
    | "dunning_window_invalid"
  >;
  /** When a running subscription ends, once its cancellation is scheduled. */
  endsAt: Known<string, "not_ending">;
  /** When the subscription ended: Paddle's cancellation, which the kept window counts from. */
  endedAt: Known<string, EndedUnknown>;
  keptUntil: Known<string, EndedUnknown>;
  reviewerEndsAt: Known<string, "not_reviewer" | "not_reported">;
  /** The owner's "Monthly update email" setting and Home's invitation to it; `null` on a reviewer account, which has neither. */
  monthlyUpdateEmail: MonthlyUpdateEmailView | null;
};

type NoNextPayment = "complimentary" | "no_subscription" | "ended" | "ending" | "paused";

type EndedUnknown = "complimentary" | "suspended" | "not_ended" | "not_reported";

type NextPaymentAmountUnknown = "not_reported" | "unavailable";

export type ExomemAccountRow = {
  email: string;
  timeZone: string | null;
  supportReference: string;
  source: "complimentary" | "paddle";
  sourceState: string;
  effectiveState: string;
  manuallySuspended: boolean;
  sourceOccurredAt: Date | null;
  /** The id of the last Paddle event applied to the entitlement. */
  sourceRevision: string | null;
  subscriptionRef: string | null;
  providerEnvironment: "sandbox" | "production" | null;
  priceId: string | null;
  priceName: string | null;
  nextBilledAt: Date | null;
  /** The date of a scheduled cancellation; Paddle clears it when the owner keeps the plan. */
  scheduledCancelAt: Date | null;
  discountId: string | null;
  graceStartedAt: Date | null;
  reviewerExpiresAt: Date | null;
  /** The tenant holds a friend offer, read as checkout reads it (`loadOwnerBillingAccount`). */
  friendOffered: boolean;
  /** Who invited the tenant with the friend price, from its friend offer. */
  friendInviterName: string | null;
  monthlyUpdateEmail: MonthlyUpdateEmailView;
};

type Environment = Record<string, string | undefined>;

/**
 * Days that Paddle keeps retrying a failed payment before it cancels, as set
 * in Paddle's payment recovery settings. There is no default: an unset value
 * makes the read-only end date unknown rather than a guess. A value outside
 * 1 to 365 days is a typo, not a dunning window, so it is unknown too.
 */
export function exomemPaddleDunningDays(
  environment: Environment = process.env
): Known<number, "dunning_window_unconfigured" | "dunning_window_invalid"> {
  const value = environment.EXOMEM_PADDLE_DUNNING_DAYS?.trim();
  if (!value) return unknown("dunning_window_unconfigured");
  const days = Number(value);
  return /^\d+$/.test(value) && days >= 1 && days <= 365
    ? known(days)
    : unknown("dunning_window_invalid");
}

function planFact(
  row: ExomemAccountRow,
  value: string | null
): Known<string, "complimentary" | "no_subscription" | "not_reported"> {
  if (row.source === "complimentary") return unknown("complimentary");
  if (!row.subscriptionRef) return unknown("no_subscription");
  return value ? known(value) : unknown("not_reported");
}

// The friend price shows on the same subscription the plan facts describe,
// and only while that subscription has not ended.
function friendPriceApplied(
  row: ExomemAccountRow,
  config: { friendPriceId: string | null; friendDiscountId: string | null }
): boolean {
  return (
    row.source === "paddle" &&
    row.subscriptionRef !== null &&
    row.sourceState !== "cancelled" &&
    carriesFriendPrice({ priceId: row.priceId, discountId: row.discountId }, config)
  );
}

/** Why no next payment is due, or null when the subscription has one. */
function noNextPayment(row: ExomemAccountRow): NoNextPayment | null {
  if (row.source === "complimentary") return "complimentary";
  if (row.sourceState === "cancelled") return "ended";
  if (row.sourceState === "paused") return "paused";
  if (!row.subscriptionRef) return "no_subscription";
  if (row.scheduledCancelAt) return "ending";
  return null;
}

function endsAt(row: ExomemAccountRow): ExomemAccountView["endsAt"] {
  return noNextPayment(row) === "ending" && row.scheduledCancelAt
    ? known(row.scheduledCancelAt.toISOString())
    : unknown("not_ending");
}

function nextPaymentAt(row: ExomemAccountRow): ExomemAccountView["nextPaymentAt"] {
  const none = noNextPayment(row);
  if (none) return unknown(none);
  return row.nextBilledAt ? known(row.nextBilledAt.toISOString()) : unknown("not_reported");
}

/** Paddle's preview of the next payment's amount; asked only when a next payment is due. */
async function nextPaymentAmount(
  account: ExomemAccountRow & { subscriptionRef: string },
  environment: Environment
): Promise<Known<ExomemMoney, NextPaymentAmountUnknown>> {
  if (!account.providerEnvironment) return unknown("unavailable");
  try {
    return await readExomemNextPaymentAmount(
      {
        subscriptionId: account.subscriptionRef,
        environment: account.providerEnvironment,
        sourceRevision: account.sourceRevision,
      },
      { config: loadExomemPaddleConfig(environment) }
    );
  } catch {
    return unknown("unavailable");
  }
}

function readOnlyUntil(
  row: ExomemAccountRow,
  environment: Environment
): ExomemAccountView["readOnlyUntil"] {
  if (row.source === "complimentary") return unknown("complimentary");
  if (row.manuallySuspended) return unknown("suspended");
  if (row.sourceState !== "past_due") return unknown("not_past_due");
  if (!row.graceStartedAt) return unknown("grace_start_unknown");
  const days = exomemPaddleDunningDays(environment);
  if (days.reason !== null) return unknown(days.reason);
  return known(new Date(row.graceStartedAt.getTime() + days.value * 86_400_000).toISOString());
}

// The same conditions under which desiredCloudCellState runs the cancelled
// window: a Paddle cancellation that no manual suspension overrides.
function endedAt(row: ExomemAccountRow): ExomemAccountView["endedAt"] {
  if (row.source === "complimentary") return unknown("complimentary");
  if (row.manuallySuspended) return unknown("suspended");
  if (row.sourceState !== "cancelled") return unknown("not_ended");
  if (!row.sourceOccurredAt) return unknown("not_reported");
  return known(row.sourceOccurredAt.toISOString());
}

// The kept window counts from the end, so it is known exactly when the end is.
function keptUntil(row: ExomemAccountRow): ExomemAccountView["keptUntil"] {
  const ended = endedAt(row);
  return ended.value === null
    ? ended
    : known(cloudCancelledKeptUntil(new Date(ended.value)).toISOString());
}

export function buildExomemAccountView(
  row: ExomemAccountRow,
  options: {
    reviewer: boolean;
    environment?: Environment;
    /** Paddle's answer, for a subscription with a next payment due. */
    nextPaymentAmount?: Known<ExomemMoney, NextPaymentAmountUnknown>;
  }
): ExomemAccountView {
  const environment = options.environment ?? process.env;
  const friendConfig = {
    friendPriceId: exomemPaddleFriendPriceId(environment),
    friendDiscountId: exomemPaddleFriendDiscountId(environment),
  };
  const none = noNextPayment(row);
  return {
    kind: options.reviewer ? "reviewer" : "owner",
    email: row.email,
    timeZone: row.timeZone ? known(row.timeZone) : unknown("not_recorded"),
    supportReference: `EX-${row.supportReference}`,
    step: consentStep({ effectiveState: row.effectiveState, sourceState: row.sourceState }),
    plan: {
      source: row.source,
      name: planFact(row, row.priceName),
      priceId: planFact(row, row.priceId),
      friendPrice: {
        offered: row.friendOffered,
        applied: friendPriceApplied(row, friendConfig),
        inviterName: row.friendInviterName,
      },
    },
    nextPaymentAt: nextPaymentAt(row),
    nextPaymentAmount: none ? unknown(none) : (options.nextPaymentAmount ?? unknown("unavailable")),
    readOnlyUntil: readOnlyUntil(row, environment),
    endsAt: endsAt(row),
    endedAt: endedAt(row),
    keptUntil: keptUntil(row),
    reviewerEndsAt: !options.reviewer
      ? unknown("not_reviewer")
      : row.reviewerExpiresAt
        ? known(row.reviewerExpiresAt.toISOString())
        : unknown("not_reported"),
    monthlyUpdateEmail: options.reviewer ? null : row.monthlyUpdateEmail,
  };
}

function dateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : new Date(value as string | Date);
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export async function loadExomemAccountView(
  session: Pick<ExomemSessionRow, "userId" | "tenantId" | "reviewerCredentialId">,
  options: { environment?: Environment } = {}
): Promise<ExomemAccountView> {
  const { rows } = await executeExomemSql`
    /* exomem:account-view */
    SELECT exomem_users.email,
           tenant.time_zone,
           tenant.support_reference,
           tenant.whats_new_digest, tenant.whats_new_digest_invitation,
           entitlement.source,
           entitlement.source_state,
           entitlement.effective_state,
           entitlement.manual_suspended_at IS NOT NULL AS manually_suspended,
           entitlement.source_occurred_at,
           entitlement.source_revision,
           entitlement.provider_subscription_ref,
           entitlement.provider_environment,
           entitlement.provider_price_id,
           entitlement.provider_price_name,
           entitlement.provider_next_billed_at,
           entitlement.provider_scheduled_change_at,
           entitlement.provider_discount_id,
           entitlement.grace_started_at,
           credential.expires_at AS reviewer_expires_at,
           friend_offer.inviter_name AS friend_inviter_name
    FROM exomem_tenants AS tenant
    JOIN exomem_users ON exomem_users.id = tenant.owner_user_id
    JOIN exomem_entitlements AS entitlement ON entitlement.tenant_id = tenant.id
    LEFT JOIN exomem_invites AS friend_offer ON friend_offer.id = tenant.friend_offer_invite_id
    LEFT JOIN exomem_marketplace_reviewer_credentials AS credential
      ON credential.id = ${session.reviewerCredentialId ?? null}::uuid
     AND credential.tenant_id = tenant.id
    WHERE tenant.id = ${session.tenantId}::uuid
      AND tenant.owner_user_id = ${session.userId}::uuid
      AND tenant.status <> 'deleted'
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) throw exomemErrors.sessionInvalid();
  // The friend offer is checkout's own read, so no page shows a price that checkout
  // does not charge.
  const billing = await loadOwnerBillingAccount(session.userId, session.tenantId);
  const environment = options.environment ?? process.env;
  const account: ExomemAccountRow = {
    email: String(row.email),
    timeZone: textOrNull(row.time_zone),
    supportReference: String(row.support_reference),
    source: row.source === "complimentary" ? "complimentary" : "paddle",
    sourceState: String(row.source_state),
    effectiveState: String(row.effective_state),
    manuallySuspended: row.manually_suspended === true,
    sourceOccurredAt: dateOrNull(row.source_occurred_at),
    sourceRevision: textOrNull(row.source_revision),
    subscriptionRef: textOrNull(row.provider_subscription_ref),
    providerEnvironment:
      row.provider_environment === "sandbox" || row.provider_environment === "production"
        ? row.provider_environment
        : null,
    priceId: textOrNull(row.provider_price_id),
    priceName: textOrNull(row.provider_price_name),
    nextBilledAt: dateOrNull(row.provider_next_billed_at),
    scheduledCancelAt: dateOrNull(row.provider_scheduled_change_at),
    discountId: textOrNull(row.provider_discount_id),
    graceStartedAt: dateOrNull(row.grace_started_at),
    reviewerExpiresAt: dateOrNull(row.reviewer_expires_at),
    friendOffered: billing?.friendOffer === true,
    friendInviterName: textOrNull(row.friend_inviter_name),
    monthlyUpdateEmail: monthlyUpdateEmailView(row),
  };
  return buildExomemAccountView(account, {
    reviewer: Boolean(session.reviewerCredentialId),
    environment,
    nextPaymentAmount:
      noNextPayment(account) || !account.subscriptionRef
        ? undefined
        : await nextPaymentAmount(
            { ...account, subscriptionRef: account.subscriptionRef },
            environment
          ),
  });
}
