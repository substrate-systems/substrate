import { cloudCancelledKeptUntil } from "./cloud-lifecycle";
import {
  clearExomemCheckoutTransaction,
  executeExomemSql,
  promoteExomemCheckoutSubscription,
} from "./db";
import { ExomemHostedError, exomemErrors } from "./errors";
import {
  cancelExomemCheckoutTransaction,
  createExomemCheckout,
  createExomemCustomerPortal,
  ExomemBillingError,
  resumeExomemCheckout,
  selectExomemCheckoutPrice,
  type ExomemCheckoutOptions,
} from "./paddle-billing";
import {
  assertExomemPaddlePurpose,
  loadExomemPaddleConfig,
  type ExomemPaddleEnvironment,
} from "./paddle-config";
import { getDefaultSqlExomemPaddleEventStore } from "./paddle-event-store";
import { reconcileExomemPaddleSubscription } from "./paddle-reconciliation";
import { recoverPaidResubscription } from "./resubscribe-recovery";

export type OwnerBillingAccount = {
  userId: string;
  tenantId: string;
  source: "complimentary" | "paddle";
  sourceState: string;
  effectiveState: string;
  providerEnvironment: ExomemPaddleEnvironment | null;
  customerRef: string | null;
  subscriptionRef: string | null;
  transactionRef: string | null;
  /** When Paddle last changed the subscription (the cancellation, for an ended one). */
  sourceOccurredAt: Date | null;
  /** The Paddle event that last changed it. */
  sourceRevision: string | null;
  manuallySuspended: boolean;
  /** The tenant accepted a friend invitation, so its checkouts use the friend price. */
  friendOffer: boolean;
  /** The owner confirmed the account's deletion, so nothing may be bought any more. */
  deleting: boolean;
  /** The account has a Cloud cell that is not deleted. */
  hasCell: boolean;
};

export type OwnerBillingSummary = {
  source: "complimentary" | "paddle";
  state: string;
  /** Exactly when `startOwnerCheckout` starts one. */
  checkoutAvailable: boolean;
  /** Only the missing cell refuses the first checkout: the unpaid place was released. */
  placeReleased: boolean;
  /**
   * The bound first payment, while its customer is known and our records still await the payment.
   * The page asks the checkout return about it, which decides at Paddle.
   */
  confirmingTransactionId: string | null;
  portalAvailable: boolean;
};

export async function loadOwnerBillingAccount(
  userId: string,
  tenantId: string
): Promise<OwnerBillingAccount | null> {
  const { rows } = await executeExomemSql`
    /* exomem:owner-billing-account */
    SELECT tenant.owner_user_id,
           entitlement.tenant_id,
           entitlement.source,
           entitlement.source_state,
           entitlement.effective_state,
           entitlement.provider_environment,
           entitlement.provider_customer_ref,
           entitlement.provider_subscription_ref,
           entitlement.provider_transaction_ref,
           entitlement.source_occurred_at,
           entitlement.source_revision,
           entitlement.manual_suspended_at IS NOT NULL AS manually_suspended,
           tenant.friend_offer_invite_id IS NOT NULL AS friend_offer,
           (tenant.status = 'deletion_pending' OR tenant.desired_state = 'deleted') AS deleting,
           exomem_cloud_active_cell_id(tenant.id) IS NOT NULL AS has_cell
    FROM exomem_entitlements AS entitlement
    JOIN exomem_tenants AS tenant ON tenant.id = entitlement.tenant_id
    WHERE tenant.owner_user_id = ${userId}
      AND tenant.id = ${tenantId}
      AND tenant.status <> 'deleted'
    LIMIT 1
  `;
  const row = rows[0];
  return row
    ? {
        userId: String(row.owner_user_id),
        tenantId: String(row.tenant_id),
        source: String(row.source) as "complimentary" | "paddle",
        sourceState: String(row.source_state),
        effectiveState: String(row.effective_state),
        providerEnvironment:
          row.provider_environment === "sandbox" || row.provider_environment === "production"
            ? row.provider_environment
            : null,
        customerRef: row.provider_customer_ref ? String(row.provider_customer_ref) : null,
        subscriptionRef: row.provider_subscription_ref
          ? String(row.provider_subscription_ref)
          : null,
        transactionRef: row.provider_transaction_ref ? String(row.provider_transaction_ref) : null,
        sourceOccurredAt: row.source_occurred_at
          ? new Date(row.source_occurred_at as string | Date)
          : null,
        sourceRevision: row.source_revision ? String(row.source_revision) : null,
        manuallySuspended: row.manually_suspended === true,
        friendOffer: row.friend_offer === true,
        deleting: row.deleting === true,
        hasCell: row.has_cell === true,
      }
    : null;
}

/**
 * An owner whose Paddle subscription ended may subscribe again while their
 * memory is still kept: the same rule that keeps the cell read-only
 * (`cloudCancelledKeptUntil`), and never while an operator suspension holds
 * or the account is being deleted.
 */
function resubscribeAllowed(account: OwnerBillingAccount, now: Date = new Date()): boolean {
  return (
    account.source === "paddle" &&
    account.sourceState === "cancelled" &&
    !account.deleting &&
    account.customerRef !== null &&
    account.providerEnvironment !== null &&
    account.sourceOccurredAt !== null &&
    !account.manuallySuspended &&
    cloudCancelledKeptUntil(account.sourceOccurredAt).getTime() > now.getTime()
  );
}

const AWAITS_FIRST_PAYMENT = ["awaiting_checkout", "checkout_pending"];

function firstCheckoutAllowed(account: OwnerBillingAccount): boolean {
  return (
    account.source === "paddle" &&
    !account.deleting &&
    !account.customerRef &&
    (!account.transactionRef || Boolean(account.providerEnvironment)) &&
    AWAITS_FIRST_PAYMENT.includes(account.sourceState)
  );
}

/**
 * Who may buy: a first checkout, or a resubscription. Any other owner, a live subscription
 * included, buys nothing. The pages are told this same answer (`billingSummary`).
 *
 * Security review finding 4: a tenant without a non-deleted Cloud cell can't buy a subscription
 * that reconcile will never have a cell to apply to. The rule is the one that token issuance
 * enforces (`assertPrincipalOwnsCloudCell`). A fresh invitation re-admits the tenant instead
 * (`redeemCloudInviteAtomic`: same capacity check, a new cell row); checkout never creates a cell.
 */
function checkoutAllowed(account: OwnerBillingAccount, now: Date): boolean {
  return (
    account.hasCell &&
    !(account.transactionRef && !account.providerEnvironment) &&
    (account.customerRef ? resubscribeAllowed(account, now) : firstCheckoutAllowed(account))
  );
}

/**
 * Binds a resubscription's new transaction to the ended entitlement. It
 * keeps the `cancelled` state, so the cell stays read-only until Paddle's
 * subscription event activates it, and it holds only if nothing changed
 * since the checks: the same last Paddle event (its revision, compared as
 * text because a timestamp read into JavaScript loses its microseconds),
 * customer and earlier transaction, inside the kept window, with a live cell.
 */
async function recordExomemResubscribeTransaction(input: {
  userId: string;
  tenantId: string;
  transactionId: string;
  environment: ExomemPaddleEnvironment;
  customerId: string;
  previousTransactionRef: string | null;
  sourceOccurredAt: Date;
  sourceRevision: string | null;
}): Promise<boolean> {
  const keptUntil = cloudCancelledKeptUntil(input.sourceOccurredAt);
  const { rows } = await executeExomemSql`
    /* exomem:record-resubscribe-transaction */
    WITH active_tenant AS (
      SELECT tenant.id
      FROM exomem_tenants AS tenant
      WHERE tenant.id = ${input.tenantId}::uuid
        AND tenant.owner_user_id = ${input.userId}::uuid
        AND tenant.status IN ('provisioning', 'active', 'suspended')
        AND tenant.desired_state <> 'deleted'
        AND EXISTS (
          SELECT 1 FROM exomem_cloud_cells AS cell
          WHERE cell.tenant_id = tenant.id AND cell.desired_state <> 'deleted'
        )
      FOR UPDATE OF tenant
    )
    UPDATE exomem_entitlements AS entitlement
    SET provider_transaction_ref = ${input.transactionId},
        provider_provenance_unresolved_fingerprint = NULL,
        updated_at = now()
    FROM active_tenant
    WHERE entitlement.tenant_id = active_tenant.id
      AND entitlement.source = 'paddle'
      AND entitlement.source_state = 'cancelled'
      AND entitlement.manual_suspended_at IS NULL
      AND entitlement.provider_environment = ${input.environment}
      AND entitlement.provider_customer_ref = ${input.customerId}
      AND entitlement.source_revision IS NOT DISTINCT FROM ${input.sourceRevision}
      AND entitlement.provider_transaction_ref IS NOT DISTINCT FROM ${input.previousTransactionRef}
      AND ${keptUntil.toISOString()}::timestamptz > now()
    RETURNING entitlement.id
  `;
  return rows.length === 1;
}

function safeBillingError(error: unknown): ExomemHostedError {
  if (error instanceof ExomemHostedError) return error;
  if (!(error instanceof ExomemBillingError)) {
    return new ExomemHostedError({
      code: "EXOMEM_BILLING_UNAVAILABLE",
      status: 503,
      message: "Evermatter billing is temporarily unavailable",
      retryable: true,
    });
  }
  return new ExomemHostedError({
    code: error.code,
    status: error.status,
    message:
      error.code === "EXOMEM_PAID_CHECKOUT_DISABLED"
        ? "paid Evermatter checkout is not enabled"
        : "Evermatter billing is temporarily unavailable",
    retryable: error.status >= 500,
  });
}

export function billingSummary(
  account: OwnerBillingAccount,
  now: Date = new Date()
): OwnerBillingSummary {
  return {
    source: account.source,
    state: account.effectiveState,
    checkoutAvailable: checkoutAllowed(account, now),
    placeReleased: !account.hasCell && firstCheckoutAllowed(account),
    confirmingTransactionId:
      account.source === "paddle" &&
      !account.deleting &&
      account.providerEnvironment &&
      account.customerRef &&
      AWAITS_FIRST_PAYMENT.includes(account.sourceState)
        ? account.transactionRef
        : null,
    portalAvailable:
      account.source === "paddle" &&
      Boolean(account.providerEnvironment) &&
      Boolean(account.customerRef),
  };
}

type RecoveredSubscriptionInput = {
  userId: string;
  tenantId: string;
  subscriptionId: string;
  environment: ExomemPaddleEnvironment;
};

type CheckoutRecoveryDependencies = {
  resume?: typeof resumeExomemCheckout;
  clearTransaction?: typeof clearExomemCheckoutTransaction;
  promoteSubscription?: typeof promoteExomemCheckoutSubscription;
  reconcileSubscription?: typeof reconcileRecoveredSubscription;
  recoverResubscription?: typeof recoverPaidResubscription;
};

type BoundCheckoutRecovery =
  | { state: "open"; checkoutUrl: string; priceId: string; discountId: string | null }
  | { state: "canceled" }
  | { state: "confirming" }
  | { state: "completed" };

export type ReturnedOwnerCheckoutResult =
  | { state: "open"; checkoutUrl: string }
  /** The payment is made and our records have its subscription. */
  | { state: "settled" }
  /** Paddle has the money, and our records do not have the subscription yet. */
  | { state: "confirming" }
  /** Paddle cancelled the transaction, so it took no payment and never will. */
  | { state: "cancelled"; checkoutAvailable: boolean; placeReleased: boolean };

async function reconcileRecoveredSubscription(input: RecoveredSubscriptionInput): Promise<void> {
  const config = loadExomemPaddleConfig();
  assertExomemPaddlePurpose(config, "reconciliation");
  if (config.environment !== input.environment) {
    throw new Error("EXOMEM_PADDLE_ENVIRONMENT_MISMATCH");
  }
  await reconcileExomemPaddleSubscription(
    {
      userId: input.userId,
      tenantId: input.tenantId,
      subscriptionId: input.subscriptionId,
      environment: input.environment,
    },
    {
      config,
      store: getDefaultSqlExomemPaddleEventStore(),
    }
  );
}

async function recoverBoundCheckout(
  userId: string,
  tenantId: string,
  account: OwnerBillingAccount,
  dependencies: CheckoutRecoveryDependencies
): Promise<BoundCheckoutRecovery> {
  if (!account.transactionRef || !account.providerEnvironment) {
    throw exomemErrors.entitlementDenied();
  }
  const transaction = await (dependencies.resume ?? resumeExomemCheckout)({
    userId,
    tenantId,
    transactionId: account.transactionRef,
    environment: account.providerEnvironment,
  });
  if (transaction.state === "open") return transaction;
  if (transaction.state === "canceled" || transaction.state === "confirming") {
    return { state: transaction.state };
  }
  const recovered = await (dependencies.promoteSubscription ?? promoteExomemCheckoutSubscription)({
    userId,
    tenantId,
    transactionId: account.transactionRef,
    subscriptionId: transaction.subscriptionId,
    customerId: transaction.customerId,
    environment: account.providerEnvironment,
  });
  if (!recovered) throw new ExomemBillingError("EXOMEM_BILLING_STATE_CONFLICT", 409);
  try {
    await (dependencies.reconcileSubscription ?? reconcileRecoveredSubscription)({
      userId,
      tenantId,
      subscriptionId: transaction.subscriptionId,
      environment: account.providerEnvironment,
    });
  } catch {
    // Promotion atomically schedules durable reconciliation. The immediate
    // attempt is only a latency optimization, so a provider outage must not
    // turn an already-promoted checkout return into an unretryable failure.
  }
  return { state: "completed" };
}

export async function ownerBillingSummary(
  userId: string,
  tenantId: string,
  load: typeof loadOwnerBillingAccount = loadOwnerBillingAccount
): Promise<OwnerBillingSummary> {
  const account = await load(userId, tenantId);
  if (!account) throw exomemErrors.sessionInvalid();
  return billingSummary(account);
}

export type OwnerCheckoutDependencies = {
  load?: typeof loadOwnerBillingAccount;
  checkout?: typeof createExomemCheckout;
  cancelTransaction?: typeof cancelExomemCheckoutTransaction;
  recordResubscribe?: typeof recordExomemResubscribeTransaction;
  selectCheckoutPrice?: typeof selectExomemCheckoutPrice;
  now?: () => Date;
} & CheckoutRecoveryDependencies;

/**
 * Whether an open checkout may be handed back. Its actual price and discount must match
 * the server selection. A legacy discount is checked at Paddle
 * for each reuse as for each new checkout: a friend offer whose discount is
 * missing or changed never reopens a checkout. The account is then read
 * again, so an owner who confirmed deletion, or whose binding or offer
 * changed while Paddle answered, gets no payable checkout.
 */
async function reusableOpenCheckout(
  account: OwnerBillingAccount,
  open: { priceId: string; discountId: string | null },
  dependencies: OwnerCheckoutDependencies,
  now: Date
): Promise<boolean> {
  const owed = await (dependencies.selectCheckoutPrice ?? selectExomemCheckoutPrice)(
    account.friendOffer
  );
  if (open.priceId !== owed.priceId || open.discountId !== owed.discountId) return false;
  const current = await (dependencies.load ?? loadOwnerBillingAccount)(
    account.userId,
    account.tenantId
  );
  if (
    !current ||
    !checkoutAllowed(current, now) ||
    current.transactionRef !== account.transactionRef ||
    current.friendOffer !== account.friendOffer
  ) {
    throw exomemErrors.entitlementDenied();
  }
  return true;
}

export type StartedOwnerCheckout =
  | { checkoutUrl: string; transactionId: string }
  /** The bound checkout is paid already, so nothing more is sold. */
  | { state: "confirming"; transactionId: string; checkoutUrl?: undefined };

/**
 * Starts or resumes the owner's checkout. A first checkout and a
 * resubscription (an ended subscription inside the kept window) are the
 * two cases; any other owner, a live subscription included, is refused.
 * The friend discount is attached only when the tenant accepted a friend
 * offer, and an open transaction that does not carry exactly the discount
 * the tenant is owed is cancelled and replaced, never reused.
 */
export async function startOwnerCheckout(
  userId: string,
  tenantId: string,
  dependencies: OwnerCheckoutDependencies = {}
): Promise<StartedOwnerCheckout> {
  const account = await (dependencies.load ?? loadOwnerBillingAccount)(userId, tenantId);
  const now = (dependencies.now ?? (() => new Date()))();
  if (!account || !checkoutAllowed(account, now)) throw exomemErrors.entitlementDenied();
  const options: ExomemCheckoutOptions = {
    friendPrice: account.friendOffer,
    customerId: account.customerRef,
  };
  try {
    if (account.customerRef) {
      return await startResubscribeCheckout(account, options, dependencies, now);
    }
    if (account.transactionRef) {
      const recovery = await recoverBoundCheckout(userId, tenantId, account, dependencies);
      if (recovery.state === "open") {
        if (await reusableOpenCheckout(account, recovery, dependencies, now)) {
          return { checkoutUrl: recovery.checkoutUrl, transactionId: account.transactionRef };
        }
        await cancelFirstCheckout(account, dependencies);
      } else if (recovery.state !== "canceled") {
        return { state: "confirming", transactionId: account.transactionRef };
      }
      const cleared = await (dependencies.clearTransaction ?? clearExomemCheckoutTransaction)({
        userId,
        tenantId,
        transactionId: account.transactionRef,
        environment: account.providerEnvironment!,
      });
      if (!cleared) throw new ExomemBillingError("EXOMEM_BILLING_STATE_CONFLICT", 409);
    }
    return await (dependencies.checkout ?? createExomemCheckout)({ userId, tenantId }, {}, options);
  } catch (error) {
    throw safeBillingError(error);
  }
}

/** An open first checkout without the discount the tenant is owed goes, then a new one opens. */
async function cancelFirstCheckout(
  account: OwnerBillingAccount,
  dependencies: OwnerCheckoutDependencies
): Promise<void> {
  const cancelled = await (dependencies.cancelTransaction ?? cancelExomemCheckoutTransaction)({
    userId: account.userId,
    tenantId: account.tenantId,
    transactionId: account.transactionRef!,
    environment: account.providerEnvironment!,
  });
  if (cancelled.state !== "canceled") {
    throw new ExomemBillingError("EXOMEM_BILLING_STATE_CONFLICT", 409);
  }
}

/**
 * A resubscription opens a new transaction for the owner's existing Paddle
 * customer. A transaction they already opened for it is reused, so a
 * second click never opens a second checkout. A completed one is asked
 * about at Paddle: if the subscription it paid for is live, it resumes the
 * owner and nothing more is bought.
 */
async function startResubscribeCheckout(
  account: OwnerBillingAccount,
  options: ExomemCheckoutOptions,
  dependencies: OwnerCheckoutDependencies,
  now: Date
): Promise<StartedOwnerCheckout> {
  const { userId, tenantId } = account;
  const previousTransactionRef = account.transactionRef;
  if (previousTransactionRef) {
    const bound = {
      userId,
      tenantId,
      transactionId: previousTransactionRef,
      environment: account.providerEnvironment!,
    };
    let previous: Awaited<ReturnType<typeof resumeExomemCheckout>> | null;
    try {
      previous = await (dependencies.resume ?? resumeExomemCheckout)(bound);
    } catch (error) {
      // The stored reference can be a transaction that is not a checkout
      // this owner opened; it is left alone. Any other failure is unresolved.
      if (!(error instanceof ExomemBillingError && error.code === "EXOMEM_TRANSACTION_NOT_OWNED")) {
        throw error;
      }
      previous = null;
    }
    if (previous?.state === "open") {
      if (await reusableOpenCheckout(account, previous, dependencies, now)) {
        return { checkoutUrl: previous.checkoutUrl, transactionId: previousTransactionRef };
      }
      const cancelled = await (dependencies.cancelTransaction ?? cancelExomemCheckoutTransaction)(
        bound
      );
      if (cancelled.state !== "canceled") {
        throw new ExomemBillingError("EXOMEM_BILLING_STATE_CONFLICT", 409);
      }
    }
    if (
      previous?.state === "confirming" ||
      (previous?.state === "completed" &&
        (await recoverResubscription(account, previous, dependencies)) === "resumed")
    ) {
      return { state: "confirming", transactionId: previousTransactionRef };
    }
  }
  const sourceOccurredAt = account.sourceOccurredAt!;
  const sourceRevision = account.sourceRevision;
  const customerId = account.customerRef!;
  return (dependencies.checkout ?? createExomemCheckout)(
    { userId, tenantId },
    {
      recordCheckoutTransaction: (input) =>
        (dependencies.recordResubscribe ?? recordExomemResubscribeTransaction)({
          ...input,
          customerId,
          previousTransactionRef,
          sourceOccurredAt,
          sourceRevision,
        }),
    },
    options
  );
}

/** Asks Paddle about the subscription a completed resubscribe checkout paid for. */
function recoverResubscription(
  account: OwnerBillingAccount,
  paid: { subscriptionId: string; customerId: string | null },
  dependencies: CheckoutRecoveryDependencies
): Promise<"resumed" | "ended"> {
  return (dependencies.recoverResubscription ?? recoverPaidResubscription)({
    userId: account.userId,
    tenantId: account.tenantId,
    environment: account.providerEnvironment!,
    transactionId: account.transactionRef!,
    customerRef: account.customerRef!,
    sourceRevision: account.sourceRevision,
    paid: { subscriptionId: paid.subscriptionId, customerId: paid.customerId },
  });
}

/**
 * What became of the checkout an owner returns to. `settled` is a payment whose
 * subscription we have, `confirming` one whose subscription we do not have yet, and
 * `cancelled` is none; anything Paddle does not say plainly throws, so the page
 * never reports an unknown payment as any of them. A cancelled transaction stays
 * bound, so every ask gets the same answer; only the next `startOwnerCheckout`
 * replaces it.
 */
export async function resumeReturnedOwnerCheckout(
  userId: string,
  tenantId: string,
  transactionId: string,
  dependencies: {
    load?: typeof loadOwnerBillingAccount;
  } & CheckoutRecoveryDependencies = {}
): Promise<ReturnedOwnerCheckoutResult> {
  const load = dependencies.load ?? loadOwnerBillingAccount;
  const account = await load(userId, tenantId);
  if (
    !account ||
    account.source !== "paddle" ||
    account.transactionRef !== transactionId ||
    !account.providerEnvironment
  ) {
    throw exomemErrors.entitlementDenied();
  }
  const cancelled = async () => {
    // Paddle took time to answer: a payment event or another tab may have moved the account on.
    const current = await load(userId, tenantId);
    if (
      current?.transactionRef !== transactionId ||
      current.sourceState !== account.sourceState ||
      current.customerRef !== account.customerRef
    ) {
      throw new ExomemBillingError("EXOMEM_BILLING_STATE_CONFLICT", 409);
    }
    const { checkoutAvailable, placeReleased } = billingSummary(current);
    return { state: "cancelled" as const, checkoutAvailable, placeReleased };
  };
  try {
    if (account.customerRef) {
      // A resubscription. Paddle's subscription event normally binds the
      // new subscription and resumes the cell; a paid one is also recovered
      // here, in case that event never arrives.
      const transaction = await (dependencies.resume ?? resumeExomemCheckout)({
        userId,
        tenantId,
        transactionId,
        environment: account.providerEnvironment,
      });
      if (transaction.state === "open") {
        return { state: "open", checkoutUrl: transaction.checkoutUrl };
      }
      if (transaction.state === "canceled") return await cancelled();
      if (transaction.state === "confirming") return transaction;
      if (account.sourceState === "cancelled") {
        try {
          await recoverResubscription(account, transaction, dependencies);
        } catch {
          // The payment is made, but nothing of it is stored. The next return or
          // checkout press, the subscription event or the lapsed-window sweep
          // asks again.
          return { state: "confirming" };
        }
      }
      return { state: "settled" };
    }
    const recovery = await recoverBoundCheckout(userId, tenantId, account, dependencies);
    if (recovery.state === "open") return { state: "open", checkoutUrl: recovery.checkoutUrl };
    if (recovery.state === "canceled") return await cancelled();
    return { state: recovery.state === "confirming" ? "confirming" : "settled" };
  } catch (error) {
    throw safeBillingError(error);
  }
}

export async function startOwnerPortal(
  userId: string,
  tenantId: string,
  dependencies: {
    load?: typeof loadOwnerBillingAccount;
    portal?: typeof createExomemCustomerPortal;
  } = {}
): Promise<{ portalUrl: string }> {
  const account = await (dependencies.load ?? loadOwnerBillingAccount)(userId, tenantId);
  if (
    !account ||
    account.source !== "paddle" ||
    !account.providerEnvironment ||
    !account.customerRef
  ) {
    throw exomemErrors.entitlementDenied();
  }
  try {
    return await (dependencies.portal ?? createExomemCustomerPortal)({
      userId,
      tenantId,
      customerId: account.customerRef,
      environment: account.providerEnvironment,
      ...(account.subscriptionRef ? { subscriptionId: account.subscriptionRef } : {}),
    });
  } catch (error) {
    throw safeBillingError(error);
  }
}
