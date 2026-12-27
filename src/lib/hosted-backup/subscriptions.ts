/**
 * Subscription state machine and Paddle event mapping per contract §10.
 *
 * Internal spelling is `cancelled` (two l's). Paddle's wire format is
 * `subscription.canceled` (one l). The mapping happens once at the boundary,
 * here.
 */

import {
  findUserIdByPaddleSubscriptionId,
  findUserIdsByPaddleCustomerId,
  upsertSubscription,
  type RunningSubscription,
  type SubscriptionRow,
  type SubscriptionUpdate,
} from "./db";
import { PaddleApiError, assertOk, paddleFetch } from "./paddle-client";
import type { SubscriptionStatus } from "./types";

type PaddleSubscriptionEventData = {
  id?: string; // paddle_subscription_id
  customer_id?: string;
  status?: string;
  next_billed_at?: string | null;
  current_billing_period?: {
    starts_at?: string;
    ends_at?: string;
  } | null;
  canceled_at?: string | null;
  scheduled_change?: { effective_at?: string; action?: string } | null;
  /**
   * `user_id` is set server-side by /api/billing/checkout and is what resolves
   * the subscriber. `ph_distinct_id` is threaded from the browser so a purchase
   * can be attributed back to the session that produced it — it is analytics
   * only, is absent whenever the SDK is blocked, and must never be used to
   * resolve a user.
   */
  custom_data?: { user_id?: string; ph_distinct_id?: string } | null;
  passthrough?: string | { user_id?: string } | null;
  updated_at?: string;
  items?: Array<{ price?: { id?: string; product_id?: string } }>;
};

export type PaddleSubscriptionEvent = {
  event_id: string;
  event_type: string;
  occurred_at?: string;
  data?: PaddleSubscriptionEventData;
};

export type ApplyResult =
  | {
      kind: "applied";
      userId: string;
      status: SubscriptionStatus;
      /**
       * Set for anonymous first-subscription events so required onboarding can
       * resume on a retry even after the first attempt created the customer
       * mapping.
       * `isNewPreAccount` is true when the users row was created by this very
       * event (no prior account for the email). Absent for the standard
       * custom_data / paddle_customer_id resolution paths.
       */
      preAccountFlow?: { resolvedByEmail: true; isNewPreAccount: boolean };
    }
  | { kind: "unknown_user" }
  | { kind: "ignored"; reason: string };

/**
 * Optional injection for unauthenticated checkout resolution. The webhook
 * route closes over Paddle API + ensurePreAccount and passes this in so the
 * pure state machine stays unaware of those concerns.
 */
export type EmailResolver = (
  customerId: string
) => Promise<{ userId: string; isNew: boolean } | null>;

const HANDLED_EVENTS = new Set([
  "subscription.created",
  "subscription.activated",
  "subscription.past_due",
  "subscription.canceled",
  "subscription.paused",
  "subscription.resumed",
  "subscription.updated",
]);

const ANONYMOUS_BOOTSTRAP_EVENTS = new Set(["subscription.created", "subscription.activated"]);

export function isHandledEvent(eventType: string): boolean {
  return HANDLED_EVENTS.has(eventType);
}

function extractUserIdFromEvent(data: PaddleSubscriptionEventData | undefined): string | null {
  const direct = data?.custom_data?.user_id;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const pt = data?.passthrough;
  if (pt && typeof pt === "object") {
    const uid = (pt as { user_id?: unknown }).user_id;
    if (typeof uid === "string" && uid.length > 0) return uid;
  }
  if (typeof pt === "string" && pt.length > 0) {
    try {
      const parsed = JSON.parse(pt) as { user_id?: unknown };
      if (typeof parsed.user_id === "string" && parsed.user_id.length > 0) {
        return parsed.user_id;
      }
    } catch {
      // legacy passthrough that isn't JSON — ignore
    }
  }
  return null;
}

function extractPlan(data: PaddleSubscriptionEventData | undefined): string | null {
  const id = data?.items?.[0]?.price?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * Applies a Paddle subscription event to our state machine. Returns a
 * structured result so the route handler can respond appropriately.
 *
 * `opts.resolveByEmail`, when provided, is used as a final-fallback
 * resolution for first-subscription events that carry no
 * custom_data.user_id and that our records assign to no single account.
 * This is how the unauthenticated marketing-page checkout (no auth on
 * /endstate, no user_id in Paddle's custom_data) gets attached to a real
 * user_id — the route handler closes over fetchPaddleCustomerEmail +
 * ensurePreAccount and passes the result in.
 */
export async function applyPaddleEvent(
  event: PaddleSubscriptionEvent,
  opts?: { resolveByEmail?: EmailResolver }
): Promise<ApplyResult> {
  if (!isHandledEvent(event.event_type)) {
    return { kind: "ignored", reason: `unhandled event type: ${event.event_type}` };
  }
  const subscriptionId = event.data?.id;
  const customerId = event.data?.customer_id;
  if (!subscriptionId || !customerId) {
    return { kind: "ignored", reason: "missing subscription_id or customer_id" };
  }

  // Resolve user. Prefer the GUI-supplied custom_data (or legacy passthrough)
  // so the very first subscription.created can land — at that point the
  // subscriptions row does not yet exist, so a lookup would fail. An event
  // without one (bought on the public page, say) belongs to the account its
  // subscription is on record for. Its customer decides only while a single
  // account has that customer: two can share one, and then no one is guessed.
  const directUserId = extractUserIdFromEvent(event.data);
  const anonymousBootstrap = !directUserId && ANONYMOUS_BOOTSTRAP_EVENTS.has(event.event_type);
  let userId = directUserId;
  if (!userId) {
    userId = await findUserIdByPaddleSubscriptionId(subscriptionId);
  }
  if (!userId) {
    const accounts = await findUserIdsByPaddleCustomerId(customerId);
    if (accounts.length === 1) userId = accounts[0];
    else if (accounts.length > 1) {
      console.warn("[hosted-backup paddle webhook] customer of several accounts, none taken", {
        event_id: event.event_id,
        event_type: event.event_type,
      });
    }
  }
  let preAccountFlow: { resolvedByEmail: true; isNewPreAccount: boolean } | undefined;
  if (!userId && anonymousBootstrap && opts?.resolveByEmail) {
    // Anonymous marketing-page checkout. Try the email-fallback path.
    const resolved = await opts.resolveByEmail(customerId);
    if (resolved) {
      userId = resolved.userId;
      preAccountFlow = { resolvedByEmail: true, isNewPreAccount: resolved.isNew };
    }
  }
  if (!userId) {
    return { kind: "unknown_user" };
  }

  // A prior failed attempt may already have upserted the subscription, so a
  // retry resolves through that record instead of email. Preserve the
  // onboarding signal for the same anonymous first-event shape.
  if (anonymousBootstrap && !preAccountFlow) {
    preAccountFlow = { resolvedByEmail: true, isNewPreAccount: false };
  }

  const update = subscriptionUpdate(event);
  if (!update) {
    return {
      kind: "ignored",
      reason: `event ${event.event_type} did not map to a transition`,
    };
  }
  await upsertSubscription({ ...update, userId });

  const result: ApplyResult = preAccountFlow
    ? { kind: "applied", userId, status: update.status, preAccountFlow }
    : { kind: "applied", userId, status: update.status };
  return result;
}

/** What an event says about its subscription; null when it maps to no state of ours. */
export function subscriptionUpdate(event: PaddleSubscriptionEvent): SubscriptionUpdate | null {
  const subscriptionId = event.data?.id;
  const customerId = event.data?.customer_id;
  const transition = mapEventToStatus(event);
  if (!subscriptionId || !customerId || !transition) return null;
  return {
    paddleSubscriptionId: subscriptionId,
    paddleCustomerId: customerId,
    plan: extractPlan(event.data),
    providerEventOccurredAt: eventTime(event),
    providerEventId: event.event_id,
    ...transition,
  };
}

function eventTime(event: PaddleSubscriptionEvent): Date {
  return event.occurred_at ? new Date(event.occurred_at) : new Date();
}

type Transition = Pick<
  SubscriptionUpdate,
  "status" | "cancelStartedAt" | "currentPeriodEnd" | "scheduledCancelAt"
>;

const STATUS_BY_EVENT: Partial<Record<string, SubscriptionUpdate["status"]>> = {
  "subscription.created": "active",
  "subscription.activated": "active",
  "subscription.resumed": "active",
  "subscription.past_due": "grace",
  "subscription.paused": "paused",
  "subscription.canceled": "cancelled",
};

// `subscription.updated` carries Paddle's canonical state in its status field.
const STATUS_BY_PADDLE_STATUS: Partial<Record<string, SubscriptionUpdate["status"]>> = {
  active: "active",
  trialing: "active",
  past_due: "grace",
  paused: "paused",
  canceled: "cancelled",
};

function mapEventToStatus(event: PaddleSubscriptionEvent): Transition | null {
  const { data } = event;
  const status =
    event.event_type === "subscription.updated"
      ? STATUS_BY_PADDLE_STATUS[data?.status ?? ""]
      : STATUS_BY_EVENT[event.event_type];
  if (!status) return null;
  const periodEnd = data?.current_billing_period?.ends_at ?? data?.next_billed_at;
  const change = status === "cancelled" ? null : data?.scheduled_change;
  return {
    status,
    cancelStartedAt:
      status !== "cancelled"
        ? null
        : data?.canceled_at
          ? new Date(data.canceled_at)
          : eventTime(event),
    currentPeriodEnd: periodEnd ? new Date(periodEnd) : null,
    scheduledCancelAt:
      change?.action === "cancel" && change.effective_at ? new Date(change.effective_at) : null,
  };
}

/** Whether an event or a subscription read from Paddle is for a Hosted Backup price. */
export function hostedBackupPriceClassification(data: PaddleSubscriptionEventData | undefined): {
  configured: boolean;
  matches: boolean;
} {
  const configuredPriceIds = new Set(
    [
      process.env.PADDLE_PRICE_ID_HOSTED_BACKUP,
      process.env.NEXT_PUBLIC_PADDLE_PRICE_ID_HOSTED_BACKUP_MONTHLY,
      process.env.NEXT_PUBLIC_PADDLE_PRICE_ID_HOSTED_BACKUP_YEARLY,
    ].filter((value): value is string => Boolean(value))
  );
  const eventPriceIds = (data?.items ?? [])
    .map((item) => item.price?.id)
    .filter((value): value is string => Boolean(value));
  return {
    configured: configuredPriceIds.size > 0,
    matches: eventPriceIds.some((priceId) => configuredPriceIds.has(priceId)),
  };
}

const RUNNING_PADDLE_STATUSES = ["active", "trialing", "past_due", "paused"];
const PADDLE_READ_TIMEOUT_MS = 5_000;

/**
 * Asks Paddle which Hosted Backup subscriptions of a person still run: each
 * known one by its id, and all of the known customers' for one that no event
 * told us about. Reads only.
 *
 * Returns null, never an empty list, unless every answer is complete and
 * certain. A 404 is no answer: the id can belong to the other Paddle
 * environment. Nor is a price that is neither ours nor the sibling product's.
 */
export async function findRunningSubscriptions(
  known: { subscriptions: string[]; customers: string[] },
  request: typeof paddleFetch = paddleFetch
): Promise<RunningSubscription[] | null> {
  const read = async (path: string): Promise<{ data?: unknown; meta?: unknown }> => {
    const res = await request(path, { signal: AbortSignal.timeout(PADDLE_READ_TIMEOUT_MS) });
    await assertOk(res);
    return (await res.json()) as { data?: unknown; meta?: unknown };
  };
  try {
    const running = new Map<string, RunningSubscription>();
    const add = (data: PaddleSubscriptionEventData) => {
      const update = subscriptionUpdate({
        event_id: "",
        event_type: "subscription.updated",
        occurred_at: data.updated_at,
        data,
      });
      if (!update || !data.updated_at || Number.isNaN(Date.parse(data.updated_at))) {
        throw new Error("PADDLE_SUBSCRIPTION_UNREADABLE");
      }
      if (update.status !== "cancelled") {
        running.set(update.paddleSubscriptionId, {
          ...update,
          boughtFor: extractUserIdFromEvent(data),
        });
      }
    };
    await Promise.all([
      ...known.subscriptions.map(async (id) => {
        const data = (await read(`/subscriptions/${encodeURIComponent(id)}`))
          .data as PaddleSubscriptionEventData;
        if (data?.id !== id) throw new Error("PADDLE_SUBSCRIPTION_MISMATCH");
        add(data);
      }),
      ...known.customers.map(async (customerId) => {
        const query = new URLSearchParams({
          customer_id: customerId,
          status: RUNNING_PADDLE_STATUSES.join(","),
          per_page: "200",
        });
        const body = await read(`/subscriptions?${query}`);
        const more = (body.meta as { pagination?: { has_more?: unknown } } | undefined)?.pagination
          ?.has_more;
        if (!Array.isArray(body.data) || more !== false) {
          throw new Error("PADDLE_SUBSCRIPTION_LIST_INCOMPLETE");
        }
        for (const data of body.data as PaddleSubscriptionEventData[]) {
          if (known.subscriptions.includes(data.id ?? "")) continue;
          if (hostedBackupPriceClassification(data).matches) add(data);
          else if (!isSiblingProduct(data)) throw new Error("PADDLE_SUBSCRIPTION_PRICE_UNKNOWN");
        }
      }),
    ]);
    return [...running.values()];
  } catch (err) {
    console.error("[hosted-backup paddle read] no usable answer", {
      code:
        err instanceof PaddleApiError
          ? `PADDLE_${err.status}`
          : err instanceof Error && err.message.startsWith("PADDLE_")
            ? err.message
            : "PADDLE_READ_FAILED",
    });
    return null;
  }
}

/** The same Paddle account and customers also serve the sibling product. */
function isSiblingProduct(data: PaddleSubscriptionEventData): boolean {
  const sibling = process.env.EXOMEM_PADDLE_PRODUCT_ID;
  return Boolean(sibling && data.items?.some((item) => item.price?.product_id === sibling));
}

/**
 * Best-effort Paddle subscription cancel. Logs and returns false on failure.
 */
export async function cancelPaddleSubscription(paddleSubscriptionId: string): Promise<boolean> {
  try {
    const res = await paddleFetch(
      `/subscriptions/${encodeURIComponent(paddleSubscriptionId)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({ effective_from: "immediately" }),
      }
    );
    await assertOk(res);
    return true;
  } catch (err) {
    console.error("[hosted-backup paddle cancel] failed:", err);
    return false;
  }
}

export const _internal = {
  mapEventToStatus,
  extractUserIdFromEvent,
  extractPlan,
  HANDLED_EVENTS,
  ANONYMOUS_BOOTSTRAP_EVENTS,
};

// Test seam — re-export type for tests
export type { SubscriptionRow };
