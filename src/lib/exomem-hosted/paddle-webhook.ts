import {
  EXOMEM_PADDLE_PRODUCT_KEY,
  ExomemPaddleConfigurationError,
  loadExomemPaddleConfig,
} from "./paddle-config";
import { carriesFriendPrice } from "./paddle-friend-price";
import {
  EXOMEM_ALPHA_BUNDLE,
  type ExomemCapability,
  type ExomemResourceLimits,
  type ExomemSourceProjection,
} from "./entitlements";

export type PaddleSourceState = Extract<ExomemSourceProjection, { source: "paddle" }>["state"];

export type PaddleRevision = Readonly<{
  occurredAt: string;
  eventId: string;
}>;

export type ExomemPaddleEventApplication = Readonly<{
  eventId: string;
  eventType: string;
  environment: "sandbox" | "production";
  origin: "webhook" | "reconciliation";
  revision: PaddleRevision;
  correlation: {
    productKey: typeof EXOMEM_PADDLE_PRODUCT_KEY;
    userId: string;
    tenantId: string;
  };
  sourceState: PaddleSourceState | null;
  capabilities: readonly ExomemCapability[];
  resourceLimits: ExomemResourceLimits;
  providerReferences: {
    customerId: string | null;
    subscriptionId: string | null;
    transactionId: string | null;
    productId: string | null;
    priceId: string | null;
  };
  /** Stored only for `subscription.*` events; null when Paddle reports no value. */
  subscriptionFacts: PaddleSubscriptionFacts;
  /**
   * The subscription carries a configured friend price or legacy discount. The store then
   * gives the tenant a friend offer in the same transaction, when this event
   * is the newest it applied.
   */
  subscriptionCarriesFriendPrice: boolean;
}>;

export type PaddleSubscriptionFacts = Readonly<{
  priceName: string | null;
  nextBilledAt: string | null;
  discountId: string | null;
  scheduledChangeAt: string | null;
}>;

export type ExomemPaddleStoreResult = Readonly<{
  outcome: "applied" | "duplicate" | "stale" | "ignored";
}>;

/**
 * Foundation adapter seam.
 *
 * A production implementation MUST execute receipt insertion/claim,
 * monotonic source projection, audit retention, and processed marking in one
 * database transaction. If the callback throws, no processed receipt may be
 * committed. It MUST update source state/revision only and must never clear or
 * overwrite `manual_suspended_at`; effective-state evaluation happens later.
 * A begin/apply pair exposed as separate methods does not satisfy this contract.
 */
export interface AtomicExomemPaddleEventStore {
  applyVerifiedEventAndMarkProcessedAtomically(
    application: ExomemPaddleEventApplication
  ): Promise<ExomemPaddleStoreResult>;
}

export type ExomemPaddleDispatchResult =
  | { kind: "not_exomem" }
  | {
      kind: "handled";
      outcome: ExomemPaddleStoreResult["outcome"];
    }
  | {
      kind: "rejected";
      code:
        | "EXOMEM_PADDLE_CONFIGURATION_INVALID"
        | "EXOMEM_PADDLE_ENVIRONMENT_MISMATCH"
        | "EXOMEM_PADDLE_PRODUCT_CONFLICT"
        | "EXOMEM_PADDLE_CORRELATION_INVALID"
        | "EXOMEM_PADDLE_EVENT_INVALID"
        | "EXOMEM_PADDLE_STORE_UNAVAILABLE"
        | "EXOMEM_PADDLE_TRANSIENT_FAILURE";
      status: 400 | 503;
    };

/**
 * Item 2 / tasks 3.4 & 3.7 (design D1/D4): the post-commit Cloud hook,
 * injectable so unit tests can count invocations without a real database.
 * Called only after `store.applyVerifiedEventAndMarkProcessedAtomically` has
 * already resolved -- i.e. only after the event-store's own single-statement
 * transaction has committed.
 */
export type CloudPaddleHook = (application: ExomemPaddleEventApplication) => Promise<void>;

type DispatchDependencies = {
  env?: Record<string, string | undefined>;
  store?: AtomicExomemPaddleEventStore;
  cloudHook?: CloudPaddleHook;
};

/**
 * The smallest possible hook onto a completely unmodified
 * paddle-event-store.ts: nothing here touches its CTEs, and it runs strictly
 * after that file's single query has already committed. Both target
 * functions are idempotent by construction (cloud-admission.ts,
 * cloud-lifecycle.ts), so a second call from a retried delivery is harmless
 * -- but gating on `outcome === "applied"` means that mostly never happens
 * anyway, since the store itself already answers "duplicate" for a replayed
 * event and "stale" for one that arrives out of order behind a newer one
 * (comparePaddleRevisions), leaving exactly one "applied" outcome, and so
 * exactly one hook call, per authoritative change.
 *
 * `reconcileCloudCellDesiredState` runs on every applied event, matching
 * D4's "every entitlement-affecting event" -- it is a no-op read+UPDATE when
 * the tenant has no Cloud cell row or the target state hasn't changed, and
 * it already maps an active/trialing entitlement to `running` on its own
 * (security review finding 13: a separate `activateCloudCellOnCheckoutAtomic`
 * call here was redundant with what reconcile already does, and has been
 * removed along with the function itself).
 */
async function defaultCloudPaddleHook(application: ExomemPaddleEventApplication): Promise<void> {
  const { reconcileCloudCellDesiredState } = await import("./cloud-lifecycle");
  await reconcileCloudCellDesiredState(application.correlation.tenantId);
  // Item 5 / task 3.7 (design D4): the one-time cancellation notice, keyed
  // on the same signal that already tells us the entitlement just became
  // cancelled -- sendCloudCancellationNoticeOnce's own claim column
  // (migration 0057) is what actually makes this idempotent under
  // redelivery; gating on outcome === "applied" above already means this
  // only runs once per genuine cancellation, but the claim is the real
  // guarantee, not this gate.
  if (application.sourceState === "cancelled") {
    const { sendCloudCancellationNoticeOnce } = await import("./cloud-cancellation-notice");
    // Security review finding 9c: the deletion date is computed from the
    // Paddle event's own occurredAt, matching desiredCloudCellState's export
    // window exactly, not from whenever this best-effort hook happens to run.
    await sendCloudCancellationNoticeOnce(
      application.correlation.tenantId,
      new Date(application.revision.occurredAt)
    );
  }
}

const INTERNAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function internalUuid(value: unknown): string | null {
  const candidate = nonEmptyString(value);
  return candidate && INTERNAL_UUID.test(candidate) ? candidate.toLowerCase() : null;
}

type PaddleItemReference = {
  productId: string | null;
  priceId: string | null;
  priceName: string | null;
};

function itemReferences(data: Record<string, unknown>): PaddleItemReference[] {
  if (!Array.isArray(data.items)) return [];
  return data.items.flatMap((item) => {
    if (!isRecord(item) || !isRecord(item.price)) return [];
    return [
      {
        productId: nonEmptyString(item.price.product_id),
        priceId: nonEmptyString(item.price.id),
        priceName: nonEmptyString(item.price.name),
      },
    ];
  });
}

/** The Exomem item of a Paddle payload: the configured product, else the first item. */
export function paddleExomemItem(
  data: Record<string, unknown>,
  productId: string | null,
  priceIds: readonly (string | null)[] = []
): PaddleItemReference | null {
  const references = itemReferences(data);
  return (
    references.find(
      (item) =>
        item.productId === productId && item.priceId !== null && priceIds.includes(item.priceId)
    ) ??
    references.find((item) => item.productId === productId) ??
    references[0] ??
    null
  );
}

function providerTimestamp(value: unknown): string | null {
  const text = nonEmptyString(value);
  return text && Number.isFinite(Date.parse(text)) ? new Date(text).toISOString() : null;
}

/**
 * Reads a Paddle subscription entity the same way for a webhook and for
 * reconciliation, so both store the same facts for the same subscription.
 */
export function paddleSubscriptionFacts(
  data: Record<string, unknown>,
  item: PaddleItemReference | null
): PaddleSubscriptionFacts {
  return {
    priceName: item?.priceName ?? null,
    nextBilledAt: providerTimestamp(data.next_billed_at),
    discountId: isRecord(data.discount) ? nonEmptyString(data.discount.id) : null,
    // Only a cancellation: Home reads this as the day access ends.
    scheduledChangeAt:
      isRecord(data.scheduled_change) && data.scheduled_change.action === "cancel"
        ? providerTimestamp(data.scheduled_change.effective_at)
        : null,
  };
}

const NO_SUBSCRIPTION_FACTS: PaddleSubscriptionFacts = Object.freeze({
  priceName: null,
  nextBilledAt: null,
  discountId: null,
  scheduledChangeAt: null,
});

export function mapPaddleSubscriptionState(state: unknown): PaddleSourceState | null {
  switch (state) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "past_due":
      return "past_due";
    case "paused":
      return "paused";
    case "canceled":
    case "cancelled":
      return "cancelled";
    default:
      return null;
  }
}

function eventSourceState(
  eventType: string,
  data: Record<string, unknown>
): PaddleSourceState | null {
  switch (eventType) {
    case "subscription.created":
    case "subscription.activated":
    case "subscription.resumed":
      return data.status === "trialing" ? "trialing" : "active";
    case "subscription.trialing":
      return "trialing";
    case "subscription.past_due":
      return "past_due";
    case "subscription.paused":
      return "paused";
    case "subscription.canceled":
    case "subscription.cancelled":
      return "cancelled";
    case "subscription.updated":
      return mapPaddleSubscriptionState(data.status);
    default:
      return null;
  }
}

export function comparePaddleRevisions(left: PaddleRevision, right: PaddleRevision): number {
  const timeDifference = Date.parse(left.occurredAt) - Date.parse(right.occurredAt);
  if (timeDifference !== 0) return timeDifference;
  return left.eventId.localeCompare(right.eventId);
}

function rejectedConfiguration(_error: ExomemPaddleConfigurationError): ExomemPaddleDispatchResult {
  return {
    kind: "rejected",
    code: "EXOMEM_PADDLE_CONFIGURATION_INVALID",
    status: 503,
  };
}

/**
 * Dispatches an event only after the shared route has verified its signature.
 * It intentionally performs no signature verification and has no import-time
 * configuration or database side effects.
 */
export async function dispatchVerifiedExomemPaddleEvent(
  rawEvent: unknown,
  dependencies: DispatchDependencies = {}
): Promise<ExomemPaddleDispatchResult> {
  if (!isRecord(rawEvent) || !isRecord(rawEvent.data)) {
    return { kind: "not_exomem" };
  }
  const env = dependencies.env ?? process.env;
  const data = rawEvent.data;
  const customData = isRecord(data.custom_data) ? data.custom_data : {};
  const explicitProductKey = nonEmptyString(customData.product_key);
  const configuredProductId = nonEmptyString(env.EXOMEM_PADDLE_PRODUCT_ID);
  const references = itemReferences(data);
  const catalogMatch = Boolean(
    configuredProductId && references.some((item) => item.productId === configuredProductId)
  );
  const keyMatch = explicitProductKey === EXOMEM_PADDLE_PRODUCT_KEY;

  if (!keyMatch && !catalogMatch) return { kind: "not_exomem" };
  if (
    (catalogMatch && explicitProductKey && explicitProductKey !== EXOMEM_PADDLE_PRODUCT_KEY) ||
    (keyMatch && configuredProductId && references.some((item) => item.productId) && !catalogMatch)
  ) {
    return {
      kind: "rejected",
      code: "EXOMEM_PADDLE_PRODUCT_CONFLICT",
      status: 400,
    };
  }

  let config;
  try {
    config = loadExomemPaddleConfig(env);
  } catch (error) {
    return rejectedConfiguration(error as ExomemPaddleConfigurationError);
  }
  const eventEnvironment = nonEmptyString(rawEvent.environment);
  // Paddle endpoint/secret + configured catalog are authoritative. Some Paddle
  // payloads omit environment; an explicit contradictory value is rejected.
  if (eventEnvironment && eventEnvironment !== config.environment) {
    return {
      kind: "rejected",
      code: "EXOMEM_PADDLE_ENVIRONMENT_MISMATCH",
      status: 400,
    };
  }

  const eventId = nonEmptyString(rawEvent.event_id);
  const eventType = nonEmptyString(rawEvent.event_type);
  const occurredAt = nonEmptyString(rawEvent.occurred_at);
  if (!eventId || !eventType || !occurredAt || !Number.isFinite(Date.parse(occurredAt))) {
    return {
      kind: "rejected",
      code: "EXOMEM_PADDLE_EVENT_INVALID",
      status: 400,
    };
  }
  const userId = internalUuid(customData.user_id);
  const tenantId = internalUuid(customData.tenant_id);
  if (!userId || !tenantId) {
    return {
      kind: "rejected",
      code: "EXOMEM_PADDLE_CORRELATION_INVALID",
      status: 400,
    };
  }
  let store = dependencies.store;
  if (!store) {
    try {
      // Lazy import keeps ordinary Endstate webhook module loading free of
      // Exomem database configuration and connection side effects.
      const { getDefaultSqlExomemPaddleEventStore } = await import("./paddle-event-store");
      store = getDefaultSqlExomemPaddleEventStore();
    } catch {
      return {
        kind: "rejected",
        code: "EXOMEM_PADDLE_STORE_UNAVAILABLE",
        status: 503,
      };
    }
  }

  const isSubscriptionEvent = eventType.startsWith("subscription.");
  const matchingReference = paddleExomemItem(data, config.productId, [
    config.priceId,
    config.friendPriceId,
  ]);
  const subscriptionFacts = isSubscriptionEvent
    ? paddleSubscriptionFacts(data, matchingReference)
    : NO_SUBSCRIPTION_FACTS;
  const application: ExomemPaddleEventApplication = {
    eventId,
    eventType,
    environment: config.environment,
    origin: "webhook",
    revision: {
      occurredAt: new Date(occurredAt).toISOString(),
      eventId,
    },
    correlation: {
      productKey: EXOMEM_PADDLE_PRODUCT_KEY,
      userId,
      tenantId,
    },
    sourceState: eventSourceState(eventType, data),
    capabilities: EXOMEM_ALPHA_BUNDLE.capabilities,
    resourceLimits: { ...EXOMEM_ALPHA_BUNDLE.resourceLimits },
    providerReferences: {
      customerId: nonEmptyString(data.customer_id),
      subscriptionId: isSubscriptionEvent ? nonEmptyString(data.id) : null,
      transactionId: eventType.startsWith("transaction.")
        ? nonEmptyString(data.id)
        : eventType === "subscription.created" || eventType === "subscription.activated"
          ? nonEmptyString(data.transaction_id)
          : null,
      productId: matchingReference?.productId ?? null,
      priceId: matchingReference?.priceId ?? null,
    },
    subscriptionFacts,
    subscriptionCarriesFriendPrice:
      isSubscriptionEvent &&
      carriesFriendPrice(
        { priceId: matchingReference?.priceId ?? null, discountId: subscriptionFacts.discountId },
        config
      ),
  };

  try {
    const result = await store.applyVerifiedEventAndMarkProcessedAtomically(application);
    if (result.outcome === "applied") {
      try {
        await (dependencies.cloudHook ?? defaultCloudPaddleHook)(application);
      } catch {
        // Best-effort: a Cloud side effect failing must never turn an
        // already committed webhook receipt into a retryable failure --
        // Paddle would then redeliver an event the store has already marked
        // applied, and the periodic Cloud reconcile sweep
        // (runBoundedCloudReconcile) revisits this tenant regardless.
        console.error({
          event: "exomem_cloud_paddle_hook_failed",
          event_type: application.eventType,
        });
      }
    }
    return { kind: "handled", outcome: result.outcome };
  } catch {
    return {
      kind: "rejected",
      code: "EXOMEM_PADDLE_TRANSIENT_FAILURE",
      status: 503,
    };
  }
}
