"use client";

import { useEffect, useState } from "react";
import {
  CheckoutEventNames,
  initializePaddle,
  type CheckoutSettings,
  type Environments,
  type Paddle,
  type PricePreviewResponse,
  type PaddleEventData,
} from "@paddle/paddle-js";
import { AnalyticsEvent, capture, currentDistinctId } from "@/lib/analytics";
import type { ExomemMoney } from "@/lib/exomem/money";

type CompletionListener = (product: CheckoutProduct | null) => void;

/**
 * What a checkout is for, carried on every event in the funnel.
 *
 * `hosted_backup` is an analytics identifier, not public copy — the public name
 * is "Endstate Cloud". It is kept verbatim so historical funnel data stays
 * queryable as one series. The retired `supporter` value stays reserved for the
 * same reason: voluntary support left Paddle for GitHub Sponsors, but the events
 * it already wrote are still in PostHog. See docs/naming.md.
 */
export type CheckoutProduct = "hosted_backup" | "transaction";

/**
 * Where in the checkout path a failure happened. One event name with a stage
 * beats three event names, because "how many checkouts failed for any reason"
 * stays a single query.
 */
type FailureStage = "sdk_init" | "missing_price_id" | "open";

function trackCheckoutFailure(
  product: CheckoutProduct,
  stage: FailureStage,
  detail?: Record<string, unknown>
): void {
  capture(AnalyticsEvent.CheckoutFailed, { product, stage, ...detail });
}

/**
 * Carries the visitor's anonymous identity into Paddle so the webhook can
 * attribute a purchase back to the browsing session that produced it.
 *
 * Returns undefined rather than a partial object when the SDK is blocked, so
 * Paddle receives no key at all instead of an empty one.
 */
function checkoutCustomData(): { ph_distinct_id: string } | undefined {
  const id = currentDistinctId();
  return id ? { ph_distinct_id: id } : undefined;
}

let paddlePromise: Promise<Paddle | null> | null = null;
const completionListeners = new Set<CompletionListener>();
const checkoutEventListeners = new Set<(event: PaddleEventData) => void>();
let activeCheckoutProduct: CheckoutProduct | null = null;
let inlineOwner: symbol | null = null;

export function completionMatchesProduct(
  completed: CheckoutProduct | null,
  expected?: CheckoutProduct
): boolean {
  return !expected || completed === expected;
}

function resolveEnvironment(): Environments {
  const raw = process.env.NEXT_PUBLIC_PADDLE_ENVIRONMENT;
  if (raw === "sandbox" || raw === "production") return raw;
  return "production";
}

function loadPaddle(): Promise<Paddle | null> {
  if (paddlePromise) return paddlePromise;

  const token = process.env.NEXT_PUBLIC_PADDLE_CLIENT_TOKEN;
  if (!token) {
    paddlePromise = Promise.resolve(null);
    console.error("[paddle] NEXT_PUBLIC_PADDLE_CLIENT_TOKEN is not set");
    return paddlePromise;
  }

  paddlePromise = initializePaddle({
    token,
    environment: resolveEnvironment(),
    eventCallback: (event) => {
      checkoutEventListeners.forEach((listener) => listener(event));
      // Inline checkout owns its transaction events; it never completes an overlay consumer.
      if (inlineOwner !== null) return;
      if (event.name === CheckoutEventNames.CHECKOUT_COMPLETED) {
        // Paddle's own callback is the only completion signal the browser gets;
        // the authoritative record is the webhook, captured server-side.
        capture(AnalyticsEvent.CheckoutCompleted, {
          // A checkout opened by its transaction can belong to a signed-in account, so its id
          // stays out of the browsing analytics.
          transaction_id:
            activeCheckoutProduct === "hosted_backup" ? (event.data?.transaction_id ?? null) : null,
          product: activeCheckoutProduct,
        });
        const completedProduct = activeCheckoutProduct;
        activeCheckoutProduct = null;
        completionListeners.forEach((fn) => {
          try {
            fn(completedProduct);
          } catch (err) {
            console.error("[paddle] completion listener threw", err);
          }
        });
      }
    },
  })
    .then((instance) => instance ?? null)
    .catch((err) => {
      console.error("[paddle] failed to initialize", err);
      return null;
    });

  return paddlePromise;
}

/** Whether Paddle's script is here: false when a blocker, a filter or the network stopped it. */
export async function paddleScriptLoads(): Promise<boolean> {
  return (await loadPaddle()) !== null;
}

/**
 * Subscribe only to the owner-bound transaction. Paddle's refusal to open a checkout names no
 * transaction, so an unnamed error counts until this transaction's first own event, never later.
 */
export async function openInlineTransactionCheckout(input: {
  transactionId: string;
  customerEmail: string;
  frameTarget: string;
  onEvent: (event: PaddleEventData) => void;
  isCurrent: () => boolean;
}): Promise<(() => void) | null> {
  const paddle = await loadPaddle();
  if (!paddle || !input.isCurrent()) return null;
  const owner = Symbol("inline checkout");
  let answered = false;
  const listener = (event: PaddleEventData) => {
    const own = event.data?.transaction_id === input.transactionId;
    const refused =
      !answered && event.name === CheckoutEventNames.CHECKOUT_ERROR && !event.data?.transaction_id;
    if (inlineOwner === owner && input.isCurrent() && (own || refused)) {
      if (own) answered = true;
      input.onEvent(event);
    }
  };
  inlineOwner = owner;
  checkoutEventListeners.add(listener);
  try {
    paddle.Checkout.open({
      transactionId: input.transactionId,
      customer: { email: input.customerEmail },
      settings: {
        displayMode: "inline",
        variant: "one-page",
        theme: document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark",
        frameTarget: input.frameTarget,
        frameInitialHeight: 450,
        frameStyle: "width:100%;background-color:transparent;border:none",
        showAddDiscounts: false,
        showAddTaxId: true,
        allowLogout: false,
      },
    });
  } catch {
    checkoutEventListeners.delete(listener);
    if (inlineOwner === owner) inlineOwner = null;
    return null;
  }
  return () => {
    checkoutEventListeners.delete(listener);
    if (inlineOwner === owner) {
      paddle.Checkout.close();
      inlineOwner = null;
    }
  };
}

type PreviewLineItem = PricePreviewResponse["data"]["details"]["lineItems"][number];

/**
 * What Paddle charges this visitor for one unit of a price: the total in the
 * visitor's currency, with their country's tax and overrides, in minor units.
 */
export type PaddlePricePreview = Readonly<{
  total: ExomemMoney;
  billingCycle: PreviewLineItem["price"]["billingCycle"];
}>;

async function previewPrice(priceId: string): Promise<PaddlePricePreview | null> {
  const paddle = await loadPaddle();
  if (!paddle) return null;
  try {
    const response = await paddle.PricePreview({ items: [{ priceId, quantity: 1 }] });
    const line = response.data.details.lineItems.find((item) => item.price.id === priceId);
    if (!line) throw new Error("price preview omitted the requested price");
    return {
      total: { amount: line.totals.total, currencyCode: response.data.currencyCode },
      billingCycle: line.price.billingCycle,
    };
  } catch (err) {
    console.error("[paddle] price preview failed", err);
    return null;
  }
}

/** Null until Paddle answers, and when it cannot; a null priceId asks nothing. */
export function usePaddlePricePreview(priceId: string | null): PaddlePricePreview | null {
  const [preview, setPreview] = useState<PaddlePricePreview | null>(null);

  useEffect(() => {
    if (!priceId) return;
    let cancelled = false;
    void previewPrice(priceId).then((result) => {
      if (!cancelled) setPreview(result);
    });
    return () => {
      cancelled = true;
    };
  }, [priceId]);

  return preview;
}

/**
 * Billing cadence for Endstate Cloud. The type name is a deliberately retained
 * internal identifier — see docs/naming.md.
 */
export type HostedBackupCadence = "monthly" | "yearly";

export type UsePaddleResult = {
  ready: boolean;
  error: string | null;
  completed: boolean;
  openHostedBackupCheckout: (cadence: HostedBackupCadence) => Promise<void>;
  openTransactionCheckout: (
    transactionId: string,
    customerEmail?: string | null
  ) => Promise<boolean>;
};

const UNAVAILABLE_MESSAGE = "Checkout is unavailable right now. Please try again later.";

async function openCheckoutWith(
  product: CheckoutProduct,
  open: (paddle: Paddle) => void
): Promise<boolean> {
  const paddle = await loadPaddle();
  if (!paddle) {
    // The SDK never initialised — usually a missing token or a blocked script.
    // Distinguishable from an open() failure, and far more likely to be systemic.
    trackCheckoutFailure(product, "sdk_init");
    alert(UNAVAILABLE_MESSAGE);
    return false;
  }
  try {
    activeCheckoutProduct = product;
    open(paddle);
    return true;
  } catch (err) {
    if (activeCheckoutProduct === product) activeCheckoutProduct = null;
    console.error("[paddle] failed to open checkout", err);
    trackCheckoutFailure(product, "open");
    alert(UNAVAILABLE_MESSAGE);
    return false;
  }
}

/**
 * An Exomem page opens Paddle's overlay in the page's own theme, the one on <html>
 * (Journey board, "paying"). Paddle draws the overlay; our logo and colours are set in
 * Paddle. Elsewhere Paddle's defaults stay.
 */
function exomemCheckoutSettings(): CheckoutSettings | undefined {
  const root = document.documentElement;
  if (!root.hasAttribute("data-evermatter")) return undefined;
  return {
    displayMode: "overlay",
    theme: root.getAttribute("data-theme") === "light" ? "light" : "dark",
  };
}

export function usePaddle(completionProduct?: CheckoutProduct): UsePaddleResult {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [completed, setCompleted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    loadPaddle().then((instance) => {
      if (cancelled) return;
      if (instance) {
        setReady(true);
      } else {
        setError("Checkout is unavailable right now.");
      }
    });

    const onComplete = (product: CheckoutProduct | null) => {
      if (completionMatchesProduct(product, completionProduct)) setCompleted(true);
    };
    completionListeners.add(onComplete);
    return () => {
      cancelled = true;
      completionListeners.delete(onComplete);
    };
  }, [completionProduct]);

  async function openHostedBackupCheckout(cadence: HostedBackupCadence): Promise<void> {
    capture(AnalyticsEvent.CheckoutStarted, { product: "hosted_backup", cadence });
    const envName =
      cadence === "yearly"
        ? "NEXT_PUBLIC_PADDLE_PRICE_ID_HOSTED_BACKUP_YEARLY"
        : "NEXT_PUBLIC_PADDLE_PRICE_ID_HOSTED_BACKUP_MONTHLY";
    const priceId =
      cadence === "yearly"
        ? process.env.NEXT_PUBLIC_PADDLE_PRICE_ID_HOSTED_BACKUP_YEARLY
        : process.env.NEXT_PUBLIC_PADDLE_PRICE_ID_HOSTED_BACKUP_MONTHLY;
    if (!priceId) {
      console.error(`[paddle] ${envName} is not set`);
      trackCheckoutFailure("hosted_backup", "missing_price_id", { cadence });
      alert(UNAVAILABLE_MESSAGE);
      return;
    }
    await openCheckoutWith("hosted_backup", (paddle) => {
      paddle.Checkout.open({
        items: [{ priceId, quantity: 1 }],
        customData: checkoutCustomData(),
      });
    });
  }

  async function openTransactionCheckout(
    transactionId: string,
    customerEmail?: string | null
  ): Promise<boolean> {
    capture(AnalyticsEvent.CheckoutStarted, { product: "transaction" });
    return openCheckoutWith("transaction", (paddle) => {
      // A transaction checkout resumes an existing Paddle transaction, which
      // already carries its own customData from when it was created.
      paddle.Checkout.open({
        transactionId,
        ...(customerEmail ? { customer: { email: customerEmail } } : {}),
        settings: exomemCheckoutSettings(),
      });
    });
  }

  return {
    ready,
    error,
    completed,
    openHostedBackupCheckout,
    openTransactionCheckout,
  };
}
