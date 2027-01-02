"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { formatMoney, isExomemMoney, type ExomemMoney } from "@/lib/exomem/money";
import { PENDING_TRANSACTION_KEY } from "@/components/PaddleTransactionOpener";
import {
  appPagePathHere,
  getPrivateJson,
  postPrivateJson,
  HostedBrowserError,
  settledCheckoutDestination,
} from "@/lib/exomem-hosted/hosted-browser";
import { JourneyHeader } from "@/app/exomem/_journey/JourneyHeader";
import { RequestLine } from "@/app/exomem/_journey/RequestLine";
import { SourceLink } from "@/app/exomem/_journey/SourceLink";
import base from "@/app/exomem/landing/base.module.css";
import { openInlineTransactionCheckout, paddleScriptLoads } from "@/lib/paddle";
import { CHECKOUT_RETURN_PARAM } from "@/lib/paddle-transaction-id";
import { CheckoutEventNames } from "@paddle/paddle-js";
import { Button, ButtonLink } from "./Button";
import { FlowField } from "./FlowField";
import { Mark } from "./Mark";
import { assistantConnectionStep } from "./subscribe-line";
import { Collapse, Crossfade, Skeleton, Swap } from "./Transitions";
import {
  formatCheckoutMoney,
  reduceCheckoutEvent,
  type InlineCheckoutState,
} from "./inline-checkout-state";
import styles from "./CheckoutInline.module.css";

/** How long Evermatter's own answer may take. */
const SERVER_DEADLINE_MS = 15_000;
/** How long Paddle's script and form may take together, from the moment Paddle is asked. */
const PADDLE_DEADLINE_MS = 60_000;
/** After this long the page says that Paddle is still loading, and offers the payment on its own page. */
const PADDLE_SLOW_MS = 10_000;
/** How long "Try again" waits to hear whether the payment was made on its own page. */
const PAID_CHECK_MS = 5_000;
const BANK_WAIT_MS = 8_000;
const SETUP_WAIT_MS = 30_000;
const COMPACT_QUERY = "(max-width: 820px), (max-height: 480px)";
/** The web's lights pass beside the page's content and the header's parts. The engine adds " *". */
const LIGHTS_CLEAR = ":is([data-field-content], header)";

/** A failure to open ends only the opening: a payment made on its own page stays shown as paid. */
const failedToOpen = (state: InlineCheckoutState): InlineCheckoutState =>
  state.phase === "loading" ? { ...state, phase: "unavailable", data: null } : state;

/** Paddle's own message as one sentence: cut between words, with one full stop. */
function paddleSentence(detail: string): string | null {
  const text = detail.trim().replace(/[.\s]+$/, "");
  if (!text) return null;
  return text.length > 160
    ? `${text.slice(0, 160).replace(/\s+\S*$/, "")}…`
    : /[?!]$/.test(text)
      ? text
      : `${text}.`;
}

type LoadStep = "server" | "script" | "form" | "refused";

/** What kept the form away, in the reader's words, by the step that did not finish. */
const LOAD_FAILURE: Record<LoadStep, { title: string; text: string }> = {
  server: {
    title: "We couldn’t open the payment",
    text: "Try again in a minute.",
  },
  script: {
    title: "This browser couldn’t reach Paddle",
    text: "cdn.paddle.com didn’t load. Turn off any blocker or VPN here, or use another device.",
  },
  form: {
    title: "Paddle’s form didn’t load",
    text: "buy.paddle.com didn’t load. Turn off any blocker, or open the payment on its own page.",
  },
  refused: {
    title: "Paddle couldn’t open this payment",
    text: "Paddle answered with an error.",
  },
};

function forgetReturnedTransaction(transactionId: string | undefined) {
  try {
    // A newer return must survive dismissal of this checkout.
    if (window.sessionStorage.getItem(PENDING_TRANSACTION_KEY) === transactionId)
      window.sessionStorage.removeItem(PENDING_TRANSACTION_KEY);
  } catch {
    /* URL recovery still works when browser storage is unavailable. */
  }
}

function updateCheckoutReturnQuery(transactionId: string | null, action: "retain" | "clear") {
  if (!transactionId) return;
  const location = new URL(window.location.href);
  const query = location.searchParams;
  if ((query.get("_ptxn") ?? query.get(CHECKOUT_RETURN_PARAM)) !== transactionId) return;
  query.delete("_ptxn");
  if (action === "retain") query.set(CHECKOUT_RETURN_PARAM, transactionId);
  else query.delete(CHECKOUT_RETURN_PARAM);
  window.history.replaceState(
    window.history.state,
    "",
    location.pathname + location.search + location.hash
  );
}

function subscribeCompact(notify: () => void) {
  const media = window.matchMedia(COMPACT_QUERY);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}

type CheckoutInlineProps = {
  email: string;
  tenantId: string | null;
  inviter?: string | null;
  onReady: () => void;
  /** Whether Home offers an export: the export flag (design.md (s)). */
  exportOffered: boolean;
  readyEmailAvailable?: boolean;
  paidOnArrival?: boolean;
  returnedTransactionId?: string;
  /** The assistant whose live consent flow resumes after payment. */
  app?: string;
  /** Where that assistant's request comes from. */
  requestFrom?: string;
};

/** One checkout at a time. After a cancelled payment, Subscribe opens a new one in its place. */
export function CheckoutInline(props: CheckoutInlineProps) {
  const [attempt, setAttempt] = useState(0);
  const fresh = attempt > 0 ? { returnedTransactionId: undefined, paidOnArrival: false } : {};
  return (
    <CheckoutAttempt
      key={attempt}
      {...props}
      {...fresh}
      onSubscribe={() => setAttempt((count) => count + 1)}
    />
  );
}

/** The owner transaction stays mounted once, while provider and cell states change around it. */
function CheckoutAttempt({
  email,
  tenantId,
  inviter,
  onReady,
  readyEmailAvailable = false,
  paidOnArrival = false,
  returnedTransactionId,
  exportOffered,
  app,
  requestFrom,
  onSubscribe,
}: CheckoutInlineProps & { onSubscribe: () => void }) {
  const id = useId();
  const frameTarget = `evermatter-checkout-${id.replaceAll(":", "")}`;
  const [checkout, setCheckout] = useState<InlineCheckoutState>({
    transactionId: null,
    phase: paidOnArrival ? "confirming" : "loading",
    data: null,
  });
  const [loadStep, setLoadStep] = useState<LoadStep>("server");
  const [paddleSlow, setPaddleSlow] = useState(false);
  const [paddleError, setPaddleError] = useState<string | null>(null);
  const [formOpened, setFormOpened] = useState(false);
  const [startingOver, setStartingOver] = useState(false);
  const [setupSlow, setSetupSlow] = useState(false);
  // Our server has the payment, so the start-up runs without this page.
  const [settled, setSettled] = useState(paidOnArrival);
  // An assistant's request waits for this page: closing it would lose the request.
  const [assistantWaits, setAssistantWaits] = useState(!!app);
  const [returnFailed, setReturnFailed] = useState(false);
  // Whether the server sells this account a new checkout after a cancelled one.
  const [canSubscribe, setCanSubscribe] = useState(false);
  const [sessionRejected, setSessionRejected] = useState(false);
  const accountRejected = !tenantId || sessionRejected;
  const [nextPayment, setNextPayment] = useState<string | null>(null);
  const [accountPrice, setAccountPrice] = useState<ExomemMoney | null>(null);
  const compact = useSyncExternalStore(
    subscribeCompact,
    () => window.matchMedia(COMPACT_QUERY).matches,
    () => false
  );
  const readyButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const paidPanel = useRef<HTMLDivElement>(null);
  const phase = checkout.phase;
  const paid = phase === "confirming" || phase === "ready_to_connect";
  const paying = phase === "paying" || phase === "slow";
  const cancelled = phase === "cancelled";
  const showCancelled = useCallback((transactionId: string, result: Record<string, unknown>) => {
    // The server may have let go of this transaction, so a reload must not ask about it again.
    forgetReturnedTransaction(transactionId);
    updateCheckoutReturnQuery(transactionId, "clear");
    setReturnFailed(false);
    setCanSubscribe(result.checkoutAvailable === true);
    setCheckout({ transactionId, phase: "cancelled", data: null });
  }, []);
  useEffect(() => {
    if (accountRejected || !tenantId) return;
    let current = true;
    void getPrivateJson(`/api/evermatter/account?tenantId=${encodeURIComponent(tenantId)}`)
      .then((result) => {
        const account = result.account as
          | { nextPaymentAt?: { value?: unknown }; nextPaymentAmount?: { value?: unknown } }
          | undefined;
        if (!current) return;
        const date = account?.nextPaymentAt?.value;
        if (typeof date === "string" && Number.isFinite(Date.parse(date))) setNextPayment(date);
        const amount = account?.nextPaymentAmount?.value;
        if (isExomemMoney(amount)) setAccountPrice(amount);
      })
      .catch((error) => {
        if (
          current &&
          error instanceof HostedBrowserError &&
          (error.status === 401 || error.status === 403)
        )
          setSessionRejected(true);
        /* Unknown facts stay unreported. */
      });
    return () => {
      current = false;
    };
  }, [tenantId, paid, accountRejected]);

  useEffect(() => {
    if (paidOnArrival || accountRejected || !tenantId) return;
    let current = true;
    let expired = false;
    let validated = false;
    let close: (() => void) | null = null;
    let deadline = 0;
    let slowNotice = 0;
    const clearTimers = () => {
      window.clearTimeout(deadline);
      window.clearTimeout(slowNotice);
    };
    const startDeadline = (ms: number) => {
      window.clearTimeout(deadline);
      deadline = window.setTimeout(() => {
        expired = true;
        close?.();
        // A returned payment may already be with Paddle, so a check that runs out of time
        // says so.
        if (returnedTransactionId && !validated) setReturnFailed(true);
        setCheckout(failedToOpen);
      }, ms);
    };
    startDeadline(SERVER_DEADLINE_MS);
    void (async () => {
      try {
        const result = await postPrivateJson(
          "/api/evermatter/billing/checkout",
          returnedTransactionId ? { tenantId, transactionId: returnedTransactionId } : { tenantId }
        );
        validated = true;
        // A late answer still counts when it says what became of the returned payment.
        const settled = result.state === "settled" && !!returnedTransactionId;
        const cancelled = result.state === "cancelled" && !!returnedTransactionId;
        if (!current || (expired && !settled && !cancelled)) return;
        if (cancelled && returnedTransactionId) {
          window.clearTimeout(deadline);
          showCancelled(returnedTransactionId, result);
          return;
        }
        if (returnedTransactionId) {
          forgetReturnedTransaction(returnedTransactionId);
          // Keep the checkout recoverable on reload. The next page load
          // must check the transaction against the signed-in owner again.
          updateCheckoutReturnQuery(returnedTransactionId, "retain");
        }
        if (settled && returnedTransactionId) {
          window.clearTimeout(deadline);
          setReturnFailed(false);
          setCheckout({ transactionId: returnedTransactionId, phase: "confirming", data: null });
          return;
        }
        const transactionId =
          typeof result.checkoutUrl === "string"
            ? new URL(result.checkoutUrl).searchParams.get("_ptxn")
            : null;
        if (!transactionId) throw new Error("Checkout transaction unavailable");
        if (!current || expired) return;
        setCheckout({ transactionId, phase: "loading", data: null });
        setLoadStep("script");
        startDeadline(PADDLE_DEADLINE_MS);
        slowNotice = window.setTimeout(() => setPaddleSlow(true), PADDLE_SLOW_MS);
        const scriptLoaded = await paddleScriptLoads();
        if (!current || expired) return;
        if (!scriptLoaded) {
          clearTimers();
          setCheckout(failedToOpen);
          return;
        }
        setLoadStep("form");
        close = await openInlineTransactionCheckout({
          transactionId,
          customerEmail: email,
          frameTarget,
          isCurrent: () => current && !expired,
          onEvent: (event) => {
            // The limit ends only with an event that ends the loading; others can come before the form.
            const opening: InlineCheckoutState = { transactionId, phase: "loading", data: null };
            const answered = reduceCheckoutEvent(opening, event).phase !== "loading";
            if (answered) clearTimers();
            if (event.name === CheckoutEventNames.CHECKOUT_ERROR) {
              setLoadStep("refused");
              setPaddleError(
                typeof event.detail === "string" ? paddleSentence(event.detail) : null
              );
            } else if (answered) setFormOpened(true);
            setCheckout((state) => reduceCheckoutEvent(state, event));
          },
        });
        if (!current) close?.();
        else if (!close && !expired) setCheckout(failedToOpen);
      } catch (error) {
        if (current && !expired) {
          if (
            error instanceof HostedBrowserError &&
            (error.status === 401 || error.status === 403)
          ) {
            setSessionRejected(true);
            return;
          }
          setReturnFailed(!!returnedTransactionId && !validated);
          setCheckout(failedToOpen);
        }
      }
    })();
    return () => {
      current = false;
      clearTimers();
      close?.();
    };
  }, [
    email,
    tenantId,
    frameTarget,
    paidOnArrival,
    returnedTransactionId,
    accountRejected,
    showCancelled,
  ]);

  // The payment can also be made on its own page, in another tab. Once that link is offered, this
  // page asks the server when the reader comes back, and before it starts over.
  const openTransaction =
    checkout.transactionId &&
    (paddleSlow || phase === "unavailable") &&
    !paid &&
    !paying &&
    !cancelled
      ? checkout.transactionId
      : null;
  const askOutcome = useCallback(async (): Promise<boolean> => {
    if (!openTransaction || !tenantId || accountRejected) return false;
    try {
      const result = await postPrivateJson("/api/evermatter/billing/checkout", {
        tenantId,
        transactionId: openTransaction,
      });
      if (result.state === "cancelled") {
        showCancelled(openTransaction, result);
        return true;
      }
      if (result.state !== "settled") return false;
      setCheckout((state) =>
        state.phase === "confirming" || state.phase === "ready_to_connect"
          ? state
          : { ...state, phase: "confirming" }
      );
      return true;
    } catch {
      // Unknown is not unpaid: the page keeps what it shows.
      return false;
    }
  }, [openTransaction, tenantId, accountRejected, showCancelled]);
  const asking = useRef<Promise<boolean> | null>(null);
  /**
   * Shows a payment that was made or cancelled; false leaves the page as it is. A click that also
   * brings the window forward asks once: the first answer about a cancelled payment can be the last.
   */
  const showOutcome = useCallback((): Promise<boolean> => {
    asking.current ??= askOutcome().finally(() => {
      asking.current = null;
    });
    return asking.current;
  }, [askOutcome]);
  const startOver = async () => {
    setStartingOver(true);
    // A server that does not answer must not hold the button.
    const reload = window.setTimeout(() => window.location.reload(), PAID_CHECK_MS);
    if (await showOutcome()) window.clearTimeout(reload);
    else window.location.reload();
  };
  useEffect(() => {
    if (!openTransaction) return;
    const onReturn = () => {
      if (document.visibilityState === "visible") void showOutcome();
    };
    document.addEventListener("visibilitychange", onReturn);
    // Another window beside this one leaves the page visible; only the focus moves.
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [openTransaction, showOutcome]);

  useEffect(() => {
    if (phase !== "paying") return;
    const timer = window.setTimeout(
      () =>
        setCheckout((state) => (state.phase === "paying" ? { ...state, phase: "slow" } : state)),
      BANK_WAIT_MS
    );
    return () => window.clearTimeout(timer);
  }, [phase]);

  useEffect(() => {
    if (phase !== "confirming" || accountRejected || !tenantId) return;
    let current = true;
    let timer = 0;
    const slow = window.setTimeout(() => setSetupSlow(true), SETUP_WAIT_MS);
    const transactionId = checkout.transactionId;
    const observe = async () => {
      try {
        // The owner-bound settlement validates the payment; readiness still comes from the cell controller.
        const settlement = transactionId
          ? await postPrivateJson("/api/evermatter/billing/checkout", { tenantId, transactionId })
          : null;
        if (current && transactionId && settlement?.state === "cancelled") {
          showCancelled(transactionId, settlement);
          return;
        }
        if (current && settlement?.state === "settled") {
          setSettled(true);
          if (settledCheckoutDestination(settlement, { consentOnly: true }))
            setAssistantWaits(true);
        }
        const status =
          !transactionId || settlement?.state === "settled"
            ? await getPrivateJson(
                `/api/evermatter/status?tenantId=${encodeURIComponent(tenantId)}`
              )
            : null;
        if (!current) return;
        if ((status?.status as { state?: unknown } | undefined)?.state === "ready") {
          const account = await getPrivateJson(
            `/api/evermatter/account?tenantId=${encodeURIComponent(tenantId)}`
          );
          const date = (account?.account as { nextPaymentAt?: { value?: unknown } } | undefined)
            ?.nextPaymentAt?.value;
          if (!current) return;
          if (typeof date === "string" && Number.isFinite(Date.parse(date))) setNextPayment(date);
          const consentPath = settlement
            ? settledCheckoutDestination(settlement, { consentOnly: true })
            : null;
          setCheckout((state) => ({
            ...state,
            phase: "ready_to_connect",
            consentPath: consentPath ?? undefined,
          }));
          return;
        }
      } catch (error) {
        if (
          current &&
          error instanceof HostedBrowserError &&
          (error.status === 401 || error.status === 403)
        ) {
          setSessionRejected(true);
          return;
        }
        // The controller and payment webhook converge independently; a later observation may succeed.
      }
      if (current) timer = window.setTimeout(observe, 2000);
    };
    void observe();
    return () => {
      current = false;
      window.clearTimeout(timer);
      window.clearTimeout(slow);
    };
  }, [phase, checkout.transactionId, tenantId, accountRejected, showCancelled]);

  useEffect(() => {
    if (phase === "unavailable" || phase === "cancelled" || accountRejected)
      retryButton.current?.focus({ preventScroll: true });
    if (phase === "ready_to_connect") readyButton.current?.focus({ preventScroll: true });
    if (paid && compact)
      paidPanel.current?.scrollIntoView({
        block: "nearest",
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
  }, [phase, paid, compact, accountRejected]);

  const failureText =
    loadStep === "refused" && paddleError
      ? `Paddle says: ${paddleError}`
      : LOAD_FAILURE[loadStep].text;
  const ownPageLink = checkout.transactionId ? (
    <ButtonLink
      href={`/checkout?_ptxn=${encodeURIComponent(checkout.transactionId)}`}
      target="_blank"
      rel="noopener noreferrer"
      prefetch={false}
      variant="ghost"
      size="step"
    >
      Open the payment on its own page
    </ButtonLink>
  ) : null;
  const data = checkout.data;
  const money = (amount: number | undefined, ledger = false) =>
    data && amount !== undefined ? formatCheckoutMoney(amount, data.currency_code, ledger) : null;
  const cycle = data?.items.find((item) => item.billing_cycle)?.billing_cycle;
  const cadence = cycle
    ? cycle.frequency === 1
      ? `a ${cycle.interval}`
      : `every ${cycle.frequency} ${cycle.interval}s`
    : null;
  const recurring =
    money(data?.recurring_totals?.total) ?? (accountPrice ? formatMoney(accountPrice) : null);
  // Paddle's form loading, or not loaded at all, draws the amount's place (Checkout-Inline:
  // a still bar once it failed); an amount the page otherwise never got is said so.
  const unreported = (width: number, height = 12) =>
    phase === "loading" || phase === "unavailable" || cancelled ? (
      <Skeleton width={width} height={height} still={phase !== "loading"} />
    ) : (
      "Not reported"
    );
  const total = money(data?.totals.total);
  const renewal = nextPayment
    ? new Intl.DateTimeFormat("en-GB", {
        day: "numeric",
        month: "short",
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }).format(new Date(nextPayment))
    : null;
  const status = accountRejected
    ? "We couldn’t check this checkout with your current sign-in. Sign in again to continue."
    : phase === "loading"
      ? paddleSlow
        ? "Still loading Paddle’s form. This can take a minute."
        : "Getting the price from Paddle."
      : phase === "unavailable"
        ? returnFailed
          ? "We couldn’t check this checkout. Your payment may have reached Paddle."
          : "Prices appear when Paddle’s form loads."
        : cancelled
          ? "This payment was cancelled. Nothing was charged for it."
          : phase === "failed"
            ? "Your payment didn’t finish. Check Paddle’s form and try again."
            : phase === "slow"
              ? "Still waiting for your bank. This can take a minute. Keep this tab open."
              : paying
                ? `Paying${total ? ` ${total}` : ""} with Paddle. Keep this tab open.`
                : phase === "ready_to_connect"
                  ? "Paid. Your Evermatter is ready."
                  : paid
                    ? !settled
                      ? setupSlow
                        ? "Still confirming your payment. Keep this page open."
                        : "Paid. Confirming your payment takes a few seconds."
                      : setupSlow && readyEmailAvailable
                        ? `We’ll email ${email} when it’s ready.`
                        : `Paid. Starting your Evermatter takes a few minutes.${
                            assistantWaits ? "" : " You can close this page and come back."
                          }`
                    : recurring && cadence
                      ? `Then ${recurring} ${cadence}. ${renewal ? `Next on ${renewal}. ` : ""}Cancel any time.`
                      : "Paddle shows your next payment before you pay.";
  const activity = useMemo(
    () =>
      paying
        ? {
            kind: "work" as const,
            on: true,
            amber: true,
            clear: LIGHTS_CLEAR,
            toward: `[data-checkout-panel="${frameTarget}"]`,
          }
        : phase === "ready_to_connect"
          ? { kind: "connect" as const, clear: LIGHTS_CLEAR }
          : undefined,
    [paying, phase, frameTarget]
  );
  const progressStep = phase === "ready_to_connect" ? 5 : paid ? 3 : paying ? 1 : 0;
  const markState =
    phase === "failed"
      ? "failed"
      : phase === "ready_to_connect"
        ? "done"
        : paying || paid
          ? "progress"
          : "rest";

  return (
    <main className={`${base.page} ${styles.page} brand-evermatter`} data-alive-surface>
      <FlowField
        kind={paying ? "hold" : paid && !paidOnArrival ? "wave" : "live"}
        activity={activity}
      />
      <JourneyHeader signedIn email={email} />
      <section className={styles.content} data-field-content data-field-lines>
        <div className={styles.heading}>
          <h1>
            <Swap k={paid ? "subscribed" : "subscribe"}>
              {paid ? "You’re subscribed" : "Subscribe to finish setting up"}
            </Swap>
          </h1>
          <p>
            {inviter
              ? `${inviter}’s friend price is applied below. Paddle takes the payment. Cancel any time.`
              : "Evermatter, billed monthly by Paddle. Cancel any time."}{" "}
            {app ? assistantConnectionStep(app) : "Next, you add it to your assistant."}
          </p>
        </div>
        <div
          className={styles.panel}
          data-checkout-panel={frameTarget}
          data-paid={paid || undefined}
          data-lit={paying || paid ? "" : undefined}
        >
          <div className={styles.summary}>
            <div className={styles.product}>
              <span
                className={styles.tile}
                data-lit={phase === "ready_to_connect" ? "" : undefined}
              >
                <Mark size={35} state={markState} steps={5} step={progressStep} />
              </span>
              <span>
                Evermatter
                {/* Exomem is a monthly subscription (the Terms), as the lede says. */}
                <span className={styles.productNote}>
                  monthly · one knowledge base for every assistant
                </span>
              </span>
            </div>
            <div className={styles.price}>
              {inviter ? <span className={styles.friend}>{inviter}’s friend price</span> : null}
              <div>
                <span className={styles.priceValue}>{recurring ?? unreported(150, 36)}</span>
                <span className={styles.cadence}>
                  {/* Paddle's own cycle wins once it reports one; beside the amount's
                      placeholder the board says what the plan is: monthly. */}
                  {cadence ??
                    (accountPrice
                      ? "next payment"
                      : phase === "loading" || phase === "unavailable" || cancelled
                        ? "a month"
                        : null)}
                </span>
              </div>
              <span className={styles.priceNote}>Cancel any time.</span>
            </div>
            {/* The price-first summary draws no plan row: the price above is the plan. */}
            <dl className={styles.ledger}>
              {data && data.totals.discount > 0 ? (
                <div>
                  <dt>{inviter ? "Friend price" : "Discount"}</dt>
                  <dd>−{money(data.totals.discount, true)}</dd>
                </div>
              ) : null}
              <div>
                <dt>
                  Tax <span>{data ? "included in total" : ""}</span>
                </dt>
                <dd>{money(data?.totals.tax, true) ?? unreported(68)}</dd>
              </div>
              <div className={styles.due}>
                <dt>
                  <Swap k={paid ? "paid" : paying ? "paying" : "due"}>
                    {paid ? "Paid today" : paying ? "Paying now" : "Due today"}
                  </Swap>
                </dt>
                <dd>
                  {money(
                    paid ? data?.totals.total : (data?.totals.balance ?? data?.totals.total),
                    true
                  ) ?? unreported(104, 20)}
                </dd>
              </div>
            </dl>
            <div className={styles.statusLine}>
              {paying || paid ? (
                <span
                  className={styles.dot}
                  data-busy={phase === "ready_to_connect" ? undefined : ""}
                  aria-hidden="true"
                />
              ) : null}
              <span>
                <Swap
                  k={
                    phase +
                    String(accountRejected) +
                    String(settled) +
                    String(setupSlow) +
                    String(renewal) +
                    String(paddleSlow)
                  }
                >
                  {status}
                </Swap>
              </span>
            </div>
          </div>
          <div className={styles.paymentArea}>
            <Crossfade
              show={
                accountRejected
                  ? "unavailable"
                  : paid
                    ? "paid"
                    : phase === "unavailable" || cancelled
                      ? "unavailable"
                      : phase === "loading"
                        ? "loading"
                        : "form"
              }
              panes={{
                form: (
                  <Collapse open={!compact || !paid}>
                    <div className={styles.form}>
                      <div className={frameTarget} />
                      <Collapse open={phase === "failed"}>
                        <p className={styles.failure}>
                          Your payment didn’t finish. Try another card or payment method.
                        </p>
                      </Collapse>
                      {paying ? <p className={styles.phoneStatus}>{status}</p> : null}
                    </div>
                  </Collapse>
                ),
                loading: (
                  <div className={styles.loading}>
                    <Skeleton height={64} />
                    <Skeleton height={64} />
                    <Skeleton height={120} />
                    {paddleSlow ? ownPageLink : null}
                  </div>
                ),
                unavailable: (
                  <div className={styles.unavailable}>
                    <h2>
                      {accountRejected
                        ? "Sign in again to continue"
                        : cancelled
                          ? "This payment was cancelled"
                          : returnFailed
                            ? "We couldn’t check this checkout"
                            : LOAD_FAILURE[loadStep].title}
                    </h2>
                    <p>
                      {accountRejected
                        ? "This does not change any payment Paddle received. Sign in to the account that opened this checkout."
                        : cancelled
                          ? `Nothing was charged for it.${canSubscribe ? " You can start a new one." : ""}`
                          : returnFailed
                            ? "Your payment may have reached Paddle. Try again, or check your account."
                            : loadStep === "server" || formOpened || returnedTransactionId
                              ? failureText
                              : `${failureText} You haven’t paid on this page.`}
                    </p>
                    <div className={styles.wide}>
                      <Button
                        ref={retryButton}
                        size="step"
                        working={startingOver && !accountRejected && !cancelled}
                        onClick={() => {
                          if (accountRejected)
                            window.location.assign(appPagePathHere("/exomem/sign-in"));
                          else if (!cancelled) void startOver();
                          else if (canSubscribe) onSubscribe();
                          else window.location.assign(appPagePathHere("/exomem/home"));
                        }}
                      >
                        {accountRejected
                          ? "Sign in again"
                          : cancelled
                            ? canSubscribe
                              ? "Subscribe"
                              : "Go to Home"
                            : startingOver
                              ? "Checking the payment…"
                              : "Try again"}
                      </Button>
                    </div>
                    {!accountRejected && !returnFailed && !cancelled ? ownPageLink : null}
                    {returnFailed || accountRejected ? (
                      <Button
                        variant="ghost"
                        size="step"
                        onClick={() => {
                          forgetReturnedTransaction(returnedTransactionId);
                          window.location.replace(appPagePathHere("/exomem/home"));
                        }}
                      >
                        Not now
                      </Button>
                    ) : null}
                  </div>
                ),
                paid: (
                  <div className={styles.paid} ref={paidPanel}>
                    <Mark size={140} state={markState} steps={5} step={progressStep} />
                    <h2>
                      <Swap k={phase + String(settled)}>
                        {phase === "ready_to_connect"
                          ? "Your Evermatter is ready"
                          : settled
                            ? "Paid. Starting your Evermatter."
                            : "Paid. Confirming your payment."}
                      </Swap>
                    </h2>
                    {phase === "confirming" ? (
                      <ol className={styles.readySteps}>
                        <li>
                          {settled ? (
                            <span className={styles.stepDone} aria-hidden="true">
                              ✓
                            </span>
                          ) : (
                            <span className={styles.stepNow} aria-hidden="true" />
                          )}
                          {settled ? "Payment received by Paddle" : "Confirming your payment"}
                        </li>
                        <li className={settled ? undefined : styles.stepNext}>
                          <span
                            className={settled ? styles.stepNow : styles.stepRing}
                            aria-hidden="true"
                          />
                          Starting your Evermatter, a few minutes
                        </li>
                        <li className={styles.stepNext}>
                          <span className={styles.stepRing} aria-hidden="true" />
                          Then you add it to your assistant
                        </li>
                      </ol>
                    ) : (
                      <p>Now add it to the assistant you use.</p>
                    )}
                    {/* The board keeps the button's place and shows it only once the Exomem is ready. */}
                    <div
                      className={
                        phase === "ready_to_connect"
                          ? styles.wide
                          : `${styles.wide} ${styles.notYet}`
                      }
                    >
                      <Button
                        ref={readyButton}
                        variant="primary"
                        size="step"
                        disabled={phase !== "ready_to_connect"}
                        onClick={() => {
                          if (checkout.consentPath)
                            window.location.replace(appPagePathHere(checkout.consentPath));
                          else {
                            updateCheckoutReturnQuery(checkout.transactionId, "clear");
                            onReady();
                          }
                        }}
                      >
                        Add it to your assistant →
                      </Button>
                    </div>
                  </div>
                ),
              }}
            />
          </div>
          <div className={styles.gets}>
            <ul>
              <li>One knowledge base for every assistant you connect</li>
              <li>Keeps what changed, why, and what replaced it</li>
              {/* No export promise while Home offers none (design.md (s)). */}
              <li>
                {exportOffered
                  ? "Plain Markdown you own. Export it any time."
                  : "Plain Markdown you own."}
              </li>
            </ul>
            {phase === "ready_to_connect" ? null : (
              <p className={styles.next}>Next: add Evermatter to your assistant</p>
            )}
          </div>
        </div>
      </section>
      <div className={styles.foot} data-field-content>
        {requestFrom ? <RequestLine from={requestFrom} /> : null}
        <SourceLink />
      </div>
      <p className={styles.announcement} role="status" aria-live="polite">
        {status}
      </p>
    </main>
  );
}
