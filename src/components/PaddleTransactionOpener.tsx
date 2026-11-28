"use client";

import { type ComponentType, useCallback, useEffect, useRef, useState } from "react";
import {
  appPagePathHere,
  postPrivateJson,
  settledCheckoutDestination,
} from "@/lib/exomem-hosted/hosted-browser";
import { usePaddle } from "@/lib/paddle";
import { PADDLE_TRANSACTION_ID } from "@/lib/paddle-transaction-id";
import { AnalyticsEvent, capture } from "@/lib/analytics";

export const PENDING_TRANSACTION_KEY = "exomem:paddle-return-transaction";
// Optional email prefill must not block a validated checkout during an account-read outage.
const EMAIL_PREFILL_WAIT_MS = 2_000;

function retainPendingTransaction(transactionId: string): void {
  try {
    window.sessionStorage.setItem(PENDING_TRANSACTION_KEY, transactionId);
  } catch {
    // In-memory retry still works when browser storage is unavailable.
  }
}

function readPendingTransaction(): string | null {
  try {
    const candidate = window.sessionStorage.getItem(PENDING_TRANSACTION_KEY);
    if (candidate && PADDLE_TRANSACTION_ID.test(candidate)) return candidate;
    window.sessionStorage.removeItem(PENDING_TRANSACTION_KEY);
  } catch {
    // The URL candidate remains available in memory for this page load.
  }
  return null;
}

function clearPendingTransaction(): void {
  try {
    window.sessionStorage.removeItem(PENDING_TRANSACTION_KEY);
  } catch {
    // Nothing sensitive is exposed if cleanup storage is unavailable.
  }
}

function OpenPaddleTransaction({
  transactionId,
  customerEmail,
  onOpened,
  onFailure,
}: {
  transactionId: string;
  customerEmail?: string | null;
  onOpened: () => void;
  onFailure?: () => void;
}) {
  const { ready, error, openTransactionCheckout } = usePaddle("transaction");
  const openedRef = useRef(false);

  useEffect(() => {
    if (error) onFailure?.();
  }, [error, onFailure]);

  useEffect(() => {
    if (!ready || openedRef.current) return;
    openedRef.current = true;
    void (async () => {
      const opened = await openTransactionCheckout(transactionId, customerEmail);
      opened ? onOpened() : onFailure?.();
    })();
  }, [ready, openTransactionCheckout, onFailure, onOpened, transactionId, customerEmail]);

  return null;
}

function returnedCheckoutMatches(
  response: Record<string, unknown>,
  transactionId: string
): boolean {
  if (response.success !== true || typeof response.checkoutUrl !== "string") return false;
  try {
    const checkout = new URL(response.checkoutUrl);
    const query = [...checkout.searchParams];
    return (
      checkout.protocol === "https:" &&
      !checkout.username &&
      !checkout.password &&
      !checkout.hash &&
      query.length === 1 &&
      query[0][0] === "_ptxn" &&
      query[0][1] === transactionId
    );
  } catch {
    return false;
  }
}

/** What a page needs to show the opener's failure in its own design. */
export type PaddleTransactionFailure = {
  message: string;
  retry: () => void;
  dismiss: () => void;
};

export function PaddleTransactionOpener({
  validationEndpoint,
  customerEmail,
  customerEmailPending = false,
  FailureView,
  onOpened,
  onFailure,
}: {
  validationEndpoint?: string;
  customerEmail?: string | null;
  customerEmailPending?: boolean;
  /** Draws the failure in the page's design system; without it the opener draws its own. */
  FailureView?: ComponentType<PaddleTransactionFailure>;
  /** Tells a page that has no validation endpoint that Paddle's checkout opened. */
  onOpened?: () => void;
  /** Tells a page that has no validation endpoint that Paddle could not load or open. */
  onFailure?: () => void;
} = {}) {
  const [transactionId, setTransactionId] = useState<string | null>(null);
  const [validationFailed, setValidationFailed] = useState(false);
  const [paddleFailed, setPaddleFailed] = useState(false);
  const [validationAttempt, setValidationAttempt] = useState(0);
  const [emailWaitExpired, setEmailWaitExpired] = useState(false);
  const candidateRef = useRef<string | null | undefined>(undefined);
  const validationRef = useRef<Promise<Record<string, unknown>> | null>(null);

  useEffect(() => {
    if (!customerEmailPending) return;
    const timer = window.setTimeout(() => setEmailWaitExpired(true), EMAIL_PREFILL_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [customerEmailPending]);

  useEffect(() => {
    if (candidateRef.current === undefined) {
      const location = new URL(window.location.href);
      const returned = location.searchParams.get("_ptxn");
      const returnedCandidate = returned && PADDLE_TRANSACTION_ID.test(returned) ? returned : null;
      const candidate = returnedCandidate ?? (validationEndpoint ? readPendingTransaction() : null);
      candidateRef.current = candidate;
      if (candidate && validationEndpoint) retainPendingTransaction(candidate);
      location.searchParams.delete("_ptxn");
      window.history.replaceState(
        window.history.state,
        "",
        `${location.pathname}${location.search}${location.hash}`
      );
    }
    const candidate = candidateRef.current;
    if (!candidate) return;
    if (!validationEndpoint) {
      setTransactionId(candidate);
      return;
    }

    let active = true;
    setValidationFailed(false);
    validationRef.current ??= postPrivateJson(validationEndpoint, {
      transactionId: candidate,
    });
    void validationRef.current
      .then((response) => {
        const settledDestination = settledCheckoutDestination(response);
        if (active && settledDestination) {
          clearPendingTransaction();
          candidateRef.current = null;
          window.location.replace(appPagePathHere(settledDestination));
          return;
        }
        if (active && returnedCheckoutMatches(response, candidate)) {
          setTransactionId(candidate);
          return;
        }
        if (active) {
          // Returning from Paddle but failing to reconnect is its own stage:
          // the money may already have moved, so this is more serious than a
          // checkout that never opened.
          capture(AnalyticsEvent.CheckoutFailed, {
            product: "transaction",
            stage: "return_validation",
            reason: "rejected",
          });
          setValidationFailed(true);
        }
      })
      .catch(() => {
        if (active) {
          capture(AnalyticsEvent.CheckoutFailed, {
            product: "transaction",
            stage: "return_validation",
            reason: "threw",
          });
          setValidationFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, [validationAttempt, validationEndpoint]);

  const handleCheckoutOpened = useCallback(() => {
    clearPendingTransaction();
    candidateRef.current = null;
    onOpened?.();
  }, [onOpened]);

  const handleCheckoutFailure = useCallback(() => {
    // No capture here on purpose: usePaddle already fired checkout_failed with
    // an sdk_init or open stage for this same failure, and capturing again
    // would double-count every one of them.
    onFailure?.();
    if (!validationEndpoint) return;
    setTransactionId(null);
    setPaddleFailed(true);
  }, [validationEndpoint, onFailure]);

  function retryValidation(): void {
    // A retry is a fresh attempt at the same transaction. Recorded so the
    // recovery UI's effectiveness is visible rather than assumed.
    capture(AnalyticsEvent.CheckoutStarted, {
      product: "transaction",
      trigger: paddleFailed ? "retry_after_open_failure" : "retry_after_validation_failure",
    });
    if (paddleFailed) {
      window.location.reload();
      return;
    }
    validationRef.current = null;
    setValidationFailed(false);
    setValidationAttempt((attempt) => attempt + 1);
  }

  function dismissValidation(): void {
    clearPendingTransaction();
    candidateRef.current = null;
    validationRef.current = null;
    setValidationFailed(false);
    setPaddleFailed(false);
  }

  if (validationFailed || paddleFailed) {
    const message = paddleFailed
      ? "Checkout couldn't open. Reload it when you're ready to try again."
      : "We couldn't reconnect to checkout. Your Evermatter account is safe.";
    if (FailureView) {
      return (
        <section aria-live="polite">
          <FailureView message={message} retry={retryValidation} dismiss={dismissValidation} />
        </section>
      );
    }
    return (
      <section
        aria-live="polite"
        className="mb-4 rounded-2xl border border-amber-300/40 bg-amber-100/10 p-4 text-sm text-slate-100"
      >
        <p>{message}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={retryValidation}
            className="rounded-full bg-white px-4 py-2 font-medium text-slate-950"
          >
            Try again
          </button>
          <button
            type="button"
            onClick={dismissValidation}
            className="rounded-full border border-white/30 px-4 py-2 font-medium text-white"
          >
            Not now
          </button>
        </div>
      </section>
    );
  }

  if (!transactionId || (customerEmailPending && !emailWaitExpired)) return null;
  return (
    <OpenPaddleTransaction
      transactionId={transactionId}
      customerEmail={customerEmail}
      onOpened={handleCheckoutOpened}
      onFailure={handleCheckoutFailure}
    />
  );
}
