import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  billingSummary,
  resumeReturnedOwnerCheckout,
  startOwnerCheckout,
  startOwnerPortal,
  type OwnerBillingAccount,
} from "../billing-account";
import { ExomemHostedError } from "../errors";
import { ExomemBillingError } from "../paddle-billing";

const ACCOUNT: OwnerBillingAccount = {
  userId: "018f2d91-7c42-7000-8000-0000000000a1",
  tenantId: "018f2d91-7c42-7000-8000-0000000000a2",
  source: "paddle",
  sourceState: "awaiting_checkout",
  effectiveState: "provisioning",
  customerRef: null,
  subscriptionRef: null,
  transactionRef: null,
  providerEnvironment: null,
  sourceOccurredAt: null,
  sourceRevision: null,
  manuallySuspended: false,
  friendOffer: false,
  deleting: false,
};

const NEW_TRANSACTION = `txn_${"n".repeat(26)}`;

const priorPriceEnv = {
  PADDLE_ENVIRONMENT: process.env.PADDLE_ENVIRONMENT,
  EXOMEM_PADDLE_PRODUCT_ID: process.env.EXOMEM_PADDLE_PRODUCT_ID,
  EXOMEM_PADDLE_PRICE_ID: process.env.EXOMEM_PADDLE_PRICE_ID,
};
before(() =>
  Object.assign(process.env, {
    PADDLE_ENVIRONMENT: "sandbox",
    EXOMEM_PADDLE_PRODUCT_ID: "pro_regular",
    EXOMEM_PADDLE_PRICE_ID: "pri_regular",
  })
);
after(() => {
  for (const [key, value] of Object.entries(priorPriceEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("owner Exomem billing account", () => {
  it("exposes checkout only for an awaiting-payment Paddle invite", () => {
    assert.deepEqual(billingSummary(ACCOUNT), {
      source: "paddle",
      state: "provisioning",
      checkoutAvailable: true,
      portalAvailable: false,
    });
  });

  it("keeps complimentary alpha out of Paddle request paths", () => {
    assert.deepEqual(
      billingSummary({
        ...ACCOUNT,
        source: "complimentary",
        sourceState: "complimentary_active",
        effectiveState: "active",
      }),
      {
        source: "complimentary",
        state: "active",
        checkoutAvailable: false,
        portalAvailable: false,
      }
    );
  });

  it("creates checkout with only session-derived owner and tenant", async () => {
    let input: unknown;
    const result = await startOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, {
      assertCloudCellOwnership: async () => undefined,
      load: async () => ACCOUNT,
      checkout: async (value) => {
        input = value;
        return {
          checkoutUrl: "https://checkout.paddle.test/exomem",
          transactionId: NEW_TRANSACTION,
        };
      },
    });
    assert.deepEqual(input, { userId: ACCOUNT.userId, tenantId: ACCOUNT.tenantId });
    assert.equal(result.checkoutUrl, "https://checkout.paddle.test/exomem");
  });

  // Security review finding 4: while a tenant has no non-deleted Cloud cell
  // row, checkout is refused -- the same ownership guard token issuance
  // already enforces (assertPrincipalOwnsCloudCell), so a subscription can
  // never be bought for a tenant reconcile has nothing to apply it to.
  it("refuses checkout instead of creating a Paddle transaction when no live cell exists", async () => {
    let checkoutCalled = false;
    let ownershipCheckedTenantId: string | undefined;
    await assert.rejects(
      startOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, {
        load: async () => ACCOUNT,
        checkout: async () => {
          checkoutCalled = true;
          return {
            checkoutUrl: "https://checkout.paddle.test/exomem",
            transactionId: NEW_TRANSACTION,
          };
        },
        assertCloudCellOwnership: async (tenantId) => {
          ownershipCheckedTenantId = tenantId;
          const { CloudPrincipalHasNoCellError } = await import("../cloud-oauth");
          throw new CloudPrincipalHasNoCellError();
        },
      }),
      (error) => error instanceof ExomemHostedError && error.code === "EXOMEM_ENTITLEMENT_DENIED"
    );
    assert.equal(checkoutCalled, false);
    assert.equal(ownershipCheckedTenantId, ACCOUNT.tenantId);
  });

  it("checks cell ownership and then creates checkout as normal when a live cell exists", async () => {
    let ownershipChecked = false;
    const result = await startOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, {
      load: async () => ACCOUNT,
      checkout: async () => ({
        checkoutUrl: "https://checkout.paddle.test/exomem",
        transactionId: NEW_TRANSACTION,
      }),
      assertCloudCellOwnership: async () => {
        ownershipChecked = true;
      },
    });
    assert.equal(ownershipChecked, true);
    assert.equal(result.checkoutUrl, "https://checkout.paddle.test/exomem");
  });

  it("reuses the authoritative Paddle transaction instead of creating an orphan retry", async () => {
    const transactionRef = `txn_${"a".repeat(26)}`;
    let resumed: unknown;
    const result = await startOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, {
      assertCloudCellOwnership: async () => undefined,
      load: async () => ({ ...ACCOUNT, transactionRef, providerEnvironment: "sandbox" }),
      checkout: async () => {
        throw new Error("must not create a second transaction");
      },
      resume: async (value) => {
        resumed = value;
        return {
          state: "open",
          checkoutUrl: "https://checkout.paddle.test/resumed",
          priceId: "pri_regular",
          discountId: null,
        };
      },
    });

    assert.deepEqual(resumed, {
      userId: ACCOUNT.userId,
      tenantId: ACCOUNT.tenantId,
      transactionId: transactionRef,
      environment: "sandbox",
    });
    assert.equal(result.checkoutUrl, "https://checkout.paddle.test/resumed");
  });

  it("resumes a returned checkout only when it is bound to the signed-in owner", async () => {
    const transactionRef = `txn_${"a".repeat(26)}`;
    let resumed: unknown;
    const result = await resumeReturnedOwnerCheckout(
      ACCOUNT.userId,
      ACCOUNT.tenantId,
      transactionRef,
      {
        load: async () => ({ ...ACCOUNT, transactionRef, providerEnvironment: "sandbox" }),
        resume: async (value) => {
          resumed = value;
          return {
            state: "open",
            checkoutUrl: `https://substratesystems.io/exomem/home?_ptxn=${transactionRef}`,
            priceId: "pri_regular",
            discountId: null,
          };
        },
      }
    );

    assert.deepEqual(resumed, {
      userId: ACCOUNT.userId,
      tenantId: ACCOUNT.tenantId,
      transactionId: transactionRef,
      environment: "sandbox",
    });
    assert.equal(result.state, "open");
    assert.match(result.checkoutUrl, new RegExp(transactionRef));
  });

  it("reports a canceled returned checkout as cancelled after compare-clearing its exact binding", async () => {
    const transactionRef = `txn_${"a".repeat(26)}`;
    const calls: Array<{ operation: string; input: unknown }> = [];

    const result = await resumeReturnedOwnerCheckout(
      ACCOUNT.userId,
      ACCOUNT.tenantId,
      transactionRef,
      {
        load: async () => ({ ...ACCOUNT, transactionRef, providerEnvironment: "sandbox" }),
        resume: async (input) => {
          calls.push({ operation: "resume", input });
          return { state: "canceled" };
        },
        clearTransaction: async (input) => {
          calls.push({ operation: "clear", input });
          return true;
        },
      }
    );

    assert.deepEqual(result, { state: "cancelled", checkoutAvailable: true });
    assert.deepEqual(calls, [
      {
        operation: "resume",
        input: {
          userId: ACCOUNT.userId,
          tenantId: ACCOUNT.tenantId,
          transactionId: transactionRef,
          environment: "sandbox",
        },
      },
      {
        operation: "clear",
        input: {
          userId: ACCOUNT.userId,
          tenantId: ACCOUNT.tenantId,
          transactionId: transactionRef,
          environment: "sandbox",
        },
      },
    ]);
  });

  const transactionRef = `txn_${"a".repeat(26)}`;
  /** An owner whose subscription ended, back at the checkout they opened to subscribe again. */
  const ended = (endedDaysAgo: number): OwnerBillingAccount => ({
    ...ACCOUNT,
    sourceState: "cancelled",
    providerEnvironment: "sandbox",
    customerRef: `ctm_${"c".repeat(26)}`,
    subscriptionRef: `sub_${"b".repeat(26)}`,
    transactionRef,
    sourceOccurredAt: new Date(Date.now() - endedDaysAgo * 86_400_000),
  });
  const notCalled = async () => {
    throw new Error("must not be called");
  };

  it("reports a resubscription's canceled checkout as cancelled, and sells a new one only in the kept window", async () => {
    for (const [endedDaysAgo, checkoutAvailable] of [
      [5, true],
      [400, false],
    ] as const)
      assert.deepEqual(
        await resumeReturnedOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, transactionRef, {
          load: async () => ended(endedDaysAgo),
          resume: async () => ({ state: "canceled" }),
          clearTransaction: notCalled,
          recoverResubscription: notCalled,
        }),
        { state: "cancelled", checkoutAvailable }
      );
  });

  it("settles a resubscription's completed checkout, also when its recovery must wait", async () => {
    for (const recoverResubscription of [async () => "resumed" as const, notCalled])
      assert.deepEqual(
        await resumeReturnedOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, transactionRef, {
          load: async () => ended(5),
          resume: async () => ({
            state: "completed",
            customerId: `ctm_${"c".repeat(26)}`,
            subscriptionId: `sub_${"d".repeat(26)}`,
          }),
          recoverResubscription,
        }),
        { state: "settled" }
      );
  });

  it("answers neither paid nor cancelled while the returned payment is unknown", async () => {
    const first = { ...ACCOUNT, transactionRef, providerEnvironment: "sandbox" as const };
    const unknown = async () => {
      throw new ExomemBillingError("EXOMEM_BILLING_STATE_CONFLICT", 409);
    };
    for (const dependencies of [
      { load: async () => first, resume: unknown },
      { load: async () => ended(5), resume: unknown },
      // Paddle says cancelled, but the account moved on meanwhile.
      {
        load: async () => first,
        resume: async () => ({ state: "canceled" as const }),
        clearTransaction: async () => false,
      },
    ])
      await assert.rejects(
        resumeReturnedOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, transactionRef, dependencies),
        (error) =>
          error instanceof ExomemHostedError && error.code === "EXOMEM_BILLING_STATE_CONFLICT"
      );
  });

  it("settles a completed returned checkout after promoting and reconciling it", async () => {
    const transactionRef = `txn_${"a".repeat(26)}`;
    const subscriptionRef = `sub_${"b".repeat(26)}`;
    const customerRef = `ctm_${"c".repeat(26)}`;
    const calls: Array<{ operation: string; input: unknown }> = [];

    const result = await resumeReturnedOwnerCheckout(
      ACCOUNT.userId,
      ACCOUNT.tenantId,
      transactionRef,
      {
        load: async () => ({ ...ACCOUNT, transactionRef, providerEnvironment: "sandbox" }),
        resume: async (input) => {
          calls.push({ operation: "resume", input });
          return {
            state: "completed",
            customerId: customerRef,
            subscriptionId: subscriptionRef,
          };
        },
        promoteSubscription: async (input) => {
          calls.push({ operation: "promote", input });
          return true;
        },
        reconcileSubscription: async (input) => {
          calls.push({ operation: "reconcile", input });
        },
      }
    );

    assert.deepEqual(result, { state: "settled" });
    assert.deepEqual(calls, [
      {
        operation: "resume",
        input: {
          userId: ACCOUNT.userId,
          tenantId: ACCOUNT.tenantId,
          transactionId: transactionRef,
          environment: "sandbox",
        },
      },
      {
        operation: "promote",
        input: {
          userId: ACCOUNT.userId,
          tenantId: ACCOUNT.tenantId,
          transactionId: transactionRef,
          subscriptionId: subscriptionRef,
          customerId: customerRef,
          environment: "sandbox",
        },
      },
      {
        operation: "reconcile",
        input: {
          userId: ACCOUNT.userId,
          tenantId: ACCOUNT.tenantId,
          subscriptionId: subscriptionRef,
          environment: "sandbox",
        },
      },
    ]);
  });

  it("settles a completed return when immediate reconciliation fails after durable promotion", async () => {
    const transactionRef = `txn_${"a".repeat(26)}`;
    const subscriptionRef = `sub_${"b".repeat(26)}`;
    let promoted = false;

    const result = await resumeReturnedOwnerCheckout(
      ACCOUNT.userId,
      ACCOUNT.tenantId,
      transactionRef,
      {
        load: async () => ({ ...ACCOUNT, transactionRef, providerEnvironment: "sandbox" }),
        resume: async () => ({
          state: "completed",
          customerId: `ctm_${"c".repeat(26)}`,
          subscriptionId: subscriptionRef,
        }),
        promoteSubscription: async () => {
          promoted = true;
          return true;
        },
        reconcileSubscription: async () => {
          throw new Error("transient provider failure with sensitive detail");
        },
      }
    );

    assert.equal(promoted, true);
    assert.deepEqual(result, { state: "settled" });
  });

  it("rejects another owner's returned transaction before contacting Paddle", async () => {
    const ownerTransaction = `txn_${"a".repeat(26)}`;
    const unboundTransaction = `txn_${"b".repeat(26)}`;
    let resumeCalls = 0;

    await assert.rejects(
      resumeReturnedOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, unboundTransaction, {
        load: async () => ({
          ...ACCOUNT,
          transactionRef: ownerTransaction,
          providerEnvironment: "sandbox",
        }),
        resume: async () => {
          resumeCalls += 1;
          return {
            state: "open",
            checkoutUrl: "https://example.invalid",
            priceId: "pri_regular",
            discountId: null,
          };
        },
      }),
      (error) => error instanceof ExomemHostedError && error.code === "EXOMEM_ENTITLEMENT_DENIED"
    );
    assert.equal(resumeCalls, 0);
  });

  it("uses internal provider references only for portal creation", async () => {
    let input: unknown;
    const result = await startOwnerPortal(ACCOUNT.userId, ACCOUNT.tenantId, {
      load: async () => ({
        ...ACCOUNT,
        sourceState: "active",
        effectiveState: "active",
        customerRef: "ctm_internal",
        subscriptionRef: "sub_internal",
        providerEnvironment: "sandbox",
      }),
      portal: async (value) => {
        input = value;
        return { portalUrl: "https://portal.paddle.test/session" };
      },
    });
    assert.deepEqual(input, {
      userId: ACCOUNT.userId,
      tenantId: ACCOUNT.tenantId,
      customerId: "ctm_internal",
      subscriptionId: "sub_internal",
      environment: "sandbox",
    });
    assert.equal(result.portalUrl, "https://portal.paddle.test/session");
  });

  it("denies provider paths for the wrong billing source", async () => {
    await assert.rejects(
      startOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, {
        load: async () => ({ ...ACCOUNT, source: "complimentary" }),
      })
    );
  });

  it("fails closed when a stored transaction has no Paddle environment provenance", async () => {
    let resumeCalls = 0;
    await assert.rejects(
      startOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, {
        load: async () => ({ ...ACCOUNT, transactionRef: `txn_${"a".repeat(26)}` }),
        resume: async () => {
          resumeCalls += 1;
          return {
            state: "open",
            checkoutUrl: "https://example.invalid",
            priceId: "pri_regular",
            discountId: null,
          };
        },
      }),
      (error) => error instanceof ExomemHostedError && error.code === "EXOMEM_ENTITLEMENT_DENIED"
    );
    assert.equal(resumeCalls, 0);
  });

  it("compare-clears a canceled checkout before creating its replacement", async () => {
    const transactionRef = `txn_${"a".repeat(26)}`;
    const calls: Array<{ operation: string; input: unknown }> = [];

    const result = await startOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, {
      assertCloudCellOwnership: async () => undefined,
      load: async () => ({ ...ACCOUNT, transactionRef, providerEnvironment: "sandbox" }),
      resume: async (input) => {
        calls.push({ operation: "resume", input });
        return { state: "canceled" };
      },
      clearTransaction: async (input) => {
        calls.push({ operation: "clear", input });
        return true;
      },
      checkout: async (input) => {
        calls.push({ operation: "checkout", input });
        return {
          checkoutUrl: "https://checkout.paddle.test/replacement",
          transactionId: NEW_TRANSACTION,
        };
      },
    });

    assert.deepEqual(calls, [
      {
        operation: "resume",
        input: {
          userId: ACCOUNT.userId,
          tenantId: ACCOUNT.tenantId,
          transactionId: transactionRef,
          environment: "sandbox",
        },
      },
      {
        operation: "clear",
        input: {
          userId: ACCOUNT.userId,
          tenantId: ACCOUNT.tenantId,
          transactionId: transactionRef,
          environment: "sandbox",
        },
      },
      {
        operation: "checkout",
        input: { userId: ACCOUNT.userId, tenantId: ACCOUNT.tenantId },
      },
    ]);
    assert.deepEqual(result, {
      checkoutUrl: "https://checkout.paddle.test/replacement",
      transactionId: NEW_TRANSACTION,
    });
  });

  it("does not replace a canceled checkout after the compare-clear loses its race", async () => {
    let checkoutCalls = 0;
    await assert.rejects(
      startOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, {
        assertCloudCellOwnership: async () => undefined,
        load: async () => ({
          ...ACCOUNT,
          transactionRef: `txn_${"a".repeat(26)}`,
          providerEnvironment: "sandbox",
        }),
        resume: async () => ({ state: "canceled" }),
        clearTransaction: async () => false,
        checkout: async () => {
          checkoutCalls += 1;
          return { checkoutUrl: "https://example.invalid", transactionId: NEW_TRANSACTION };
        },
      }),
      (error) =>
        error instanceof ExomemHostedError && error.code === "EXOMEM_BILLING_STATE_CONFLICT"
    );
    assert.equal(checkoutCalls, 0);
  });

  it("promotes and reconciles a completed checkout without creating another transaction", async () => {
    const transactionRef = `txn_${"a".repeat(26)}`;
    const subscriptionRef = `sub_${"b".repeat(26)}`;
    const customerRef = `ctm_${"c".repeat(26)}`;
    const calls: Array<{ operation: string; input: unknown }> = [];

    await assert.rejects(
      startOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, {
        assertCloudCellOwnership: async () => undefined,
        load: async () => ({ ...ACCOUNT, transactionRef, providerEnvironment: "sandbox" }),
        resume: async (input) => {
          calls.push({ operation: "resume", input });
          return {
            state: "completed",
            customerId: customerRef,
            subscriptionId: subscriptionRef,
          };
        },
        promoteSubscription: async (input) => {
          calls.push({ operation: "promote", input });
          return true;
        },
        reconcileSubscription: async (input) => {
          calls.push({ operation: "reconcile", input });
        },
        checkout: async () => {
          throw new Error("must not create a transaction after Paddle completed checkout");
        },
      }),
      (error) =>
        error instanceof ExomemHostedError && error.code === "EXOMEM_BILLING_STATE_CONFLICT"
    );

    assert.deepEqual(calls, [
      {
        operation: "resume",
        input: {
          userId: ACCOUNT.userId,
          tenantId: ACCOUNT.tenantId,
          transactionId: transactionRef,
          environment: "sandbox",
        },
      },
      {
        operation: "promote",
        input: {
          userId: ACCOUNT.userId,
          tenantId: ACCOUNT.tenantId,
          transactionId: transactionRef,
          environment: "sandbox",
          customerId: customerRef,
          subscriptionId: subscriptionRef,
        },
      },
      {
        operation: "reconcile",
        input: {
          userId: ACCOUNT.userId,
          tenantId: ACCOUNT.tenantId,
          subscriptionId: subscriptionRef,
          environment: "sandbox",
        },
      },
    ]);
  });

  it("replaces an open checkout without the friend discount once the owner has a friend offer", async () => {
    const transactionRef = `txn_${"a".repeat(26)}`;
    const cancelled: string[] = [];
    let options: unknown;
    const bound = { ...ACCOUNT, transactionRef, providerEnvironment: "sandbox" as const };

    const result = await startOwnerCheckout(ACCOUNT.userId, ACCOUNT.tenantId, {
      assertCloudCellOwnership: async () => undefined,
      load: async () => ({ ...bound, friendOffer: true }),
      selectCheckoutPrice: async () => ({
        priceId: "pri_regular",
        discountId: `dsc_${"f".repeat(26)}`,
      }),
      resume: async () => ({
        state: "open",
        checkoutUrl: "https://checkout.paddle.test/full-price",
        priceId: "pri_regular",
        discountId: null,
      }),
      cancelTransaction: async (input) => {
        cancelled.push(input.transactionId);
        return { state: "canceled" };
      },
      clearTransaction: async () => true,
      checkout: async (_input, _dependencies, checkoutOptions) => {
        options = checkoutOptions;
        return {
          checkoutUrl: "https://checkout.paddle.test/friend",
          transactionId: NEW_TRANSACTION,
        };
      },
    });

    // The full-price checkout is cancelled at Paddle, and a friend-price one replaces it.
    assert.deepEqual(cancelled, [transactionRef]);
    assert.deepEqual(options, { friendPrice: true, customerId: null });
    assert.equal(result.transactionId, NEW_TRANSACTION);
  });
});
