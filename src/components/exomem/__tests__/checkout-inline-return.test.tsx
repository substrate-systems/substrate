import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { settledCheckoutDestination } from "../../../lib/exomem-hosted/hosted-browser";

// The checkout's own logic runs for real. Its stylesheets, its drawn children and the
// browser's network and Paddle are stood in for, since this runner loads no CSS.
let checksAsked: unknown[] = [];
let answerCheck: (result: Record<string, unknown> | Promise<never>) => void = () => {};
let scriptLoads = true;
let scriptAnswer: Promise<boolean> | null = null;
let tellPaddleEvent: (event: Record<string, unknown>) => void = () => {};
before(() => {
  mock.module("../CheckoutInline.module.css", {
    defaultExport: { stepDone: "stepDone", stepNow: "stepNow", stepRing: "stepRing" },
  });
  mock.module("../Transitions.module.css", { defaultExport: {} });
  mock.module("../../../app/exomem/landing/base.module.css", { defaultExport: {} });
  mock.module("../Button", {
    namedExports: {
      Button: ({
        children,
        onClick,
        disabled,
        working,
        ref,
      }: {
        children: ReactNode;
        onClick?: () => void;
        disabled?: boolean;
        working?: boolean;
        ref?: Ref<HTMLButtonElement>;
      }) =>
        createElement(
          "button",
          // As the real button: a working one ignores its clicks.
          { ref, disabled, "aria-busy": working, onClick: working ? undefined : onClick },
          children
        ),
      ButtonLink: ({
        children,
        href,
        onClick,
      }: {
        children: ReactNode;
        href: string;
        onClick?: () => void;
      }) => createElement("a", { href, onClick }, children),
    },
  });
  for (const [path, name] of [
    ["../FlowField", "FlowField"],
    ["../Mark", "Mark"],
    ["../../../app/exomem/_journey/JourneyHeader", "JourneyHeader"],
    ["../../../app/exomem/_journey/RequestLine", "RequestLine"],
    ["../../../app/exomem/_journey/SourceLink", "SourceLink"],
  ])
    mock.module(path, { namedExports: { [name]: () => null } });
  mock.module("../../PaddleTransactionOpener", {
    namedExports: { PENDING_TRANSACTION_KEY: "exomem-pending-transaction" },
  });
  mock.module("@paddle/paddle-js", {
    namedExports: {
      CheckoutEventNames: {
        CHECKOUT_LOADED: "checkout.loaded",
        CHECKOUT_COMPLETED: "checkout.completed",
        CHECKOUT_ERROR: "checkout.error",
        CHECKOUT_PAYMENT_INITIATED: "checkout.payment.initiated",
      },
    },
  });
  mock.module("../../../lib/paddle", {
    namedExports: {
      openInlineTransactionCheckout: async ({ onEvent }: { onEvent: typeof tellPaddleEvent }) => {
        tellPaddleEvent = onEvent;
        return () => {};
      },
      paddleScriptLoads: async () => scriptAnswer ?? scriptLoads,
    },
  });
  mock.module("../../../lib/exomem-hosted/hosted-browser", {
    namedExports: {
      settledCheckoutDestination,
      HostedBrowserError: class extends Error {
        status = 0;
      },
      // Account and status reads never answer; only the checkout check matters here.
      getPrivateJson: () => new Promise(() => {}),
      postPrivateJson: (path: string, body: unknown) => {
        if (path !== "/api/evermatter/billing/checkout") return new Promise(() => {});
        checksAsked.push(body);
        return new Promise((resolve) => (answerCheck = resolve));
      },
    },
  });
});
after(() => mock.reset());

/** Every pane stays in the document; the ones that are not shown are inert. */
function shownText(): string {
  const shown = document.body.cloneNode(true) as HTMLElement;
  shown.querySelectorAll("[inert]").forEach((pane) => pane.remove());
  return shown.textContent ?? "";
}
const shownLink = () =>
  [...document.querySelectorAll("a")].find((link) => !link.closest("[inert]"));

type Timer = { run: () => void; ms: number; cleared: boolean };

async function withCheckout(
  returnedTransactionId: string | undefined,
  check: (page: { timers: Timer[]; text: () => string }) => Promise<void>,
  sold: {
    checkoutAvailable: boolean;
    placeReleased: boolean;
    confirmingTransactionId?: string;
  } = { checkoutAvailable: true, placeReleased: false }
) {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: `http://localhost/exomem/setup${returnedTransactionId ? `?_ptxn=${returnedTransactionId}` : ""}`,
    pretendToBeVisual: true,
  });
  checksAsked = [];
  const timers: Timer[] = [];
  Object.assign(dom.window, {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    setTimeout: (run: () => void, ms: number) => timers.push({ run, ms, cleared: false }),
    clearTimeout: (id: number) => {
      if (timers[id - 1]) timers[id - 1].cleared = true;
    },
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { CheckoutInline } = await import("../CheckoutInline");
  const root = createRoot(document.getElementById("mount")!);
  try {
    await act(async () =>
      root.render(
        createElement(CheckoutInline, {
          email: "owner@example.test",
          tenantId: "tenant-1",
          onReady: () => {},
          exportOffered: true,
          returnedTransactionId,
          purchase: { confirmingTransactionId: null, ...sold },
          supportReference: "EX-1234",
        })
      )
    );
    await check({ timers, text: shownText });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

const running = (timers: Timer[], ms = 15_000) =>
  timers.filter((timer) => timer.ms === ms && !timer.cleared);
const bound = (name: string) => ({
  name,
  data: {
    transaction_id: "txn_new",
    currency_code: "EUR",
    items: [],
    totals: { total: 12, tax: 2, discount: 0, balance: 12 },
    recurring_totals: { total: 12 },
  },
});
const opened = { checkoutUrl: "https://evermatter.test/checkout?_ptxn=txn_new" };
/** The server answers with an error, as `postPrivateJson` throws it. */
async function refuseCheck(status: number) {
  const { HostedBrowserError } = await import("../../../lib/exomem-hosted/hosted-browser");
  const error = Object.assign(Object.create(HostedBrowserError.prototype), { status });
  await act(async () => answerCheck(Promise.reject(error)));
}
const ownPage = () => shownLink()?.getAttribute("href");

it("keeps a returned payment possible when its check outlasts the deadline", () =>
  withCheckout("txn_returned", async ({ timers, text }) => {
    // The server check has not answered when the 15 s deadline passes.
    await act(async () => running(timers)[0].run());
    assert.match(text(), /We couldn’t check this checkout/);
    assert.match(text(), /Your payment may have reached Paddle/);
    assert.doesNotMatch(text(), /haven’t paid on this page/);

    // The late answer says the payment settled: the checkout shows it as paid.
    await act(async () => answerCheck({ state: "settled" }));
    assert.match(text(), /You’re subscribed/);
  }));

it("says that our server did not answer, with no payment to open", () =>
  withCheckout(undefined, async ({ timers, text }) => {
    await act(async () => running(timers)[0].run());
    assert.match(text(), /We couldn’t open the payment/);
    assert.doesNotMatch(text(), /haven’t paid/);
    assert.equal(ownPage(), undefined);
  }));

it("says that Paddle's script was stopped, and offers the payment on its own page", async () => {
  scriptLoads = false;
  try {
    await withCheckout(undefined, async ({ timers, text }) => {
      await act(async () => answerCheck(opened));
      assert.match(text(), /This browser couldn’t reach Paddle/);
      assert.match(text(), /cdn\.paddle\.com/);
      assert.equal(ownPage(), "/checkout?_ptxn=txn_new");
      assert.equal(running(timers).length + running(timers, 60_000).length, 0);
    });
  } finally {
    scriptLoads = true;
  }
});

it("gives Paddle a minute after our server's answer, and offers its own page after 10 seconds", () =>
  withCheckout(undefined, async ({ timers, text }) => {
    const [server] = running(timers);
    await act(async () => answerCheck(opened));
    assert.equal(server.cleared, true);
    assert.equal(ownPage(), undefined);
    await act(async () => running(timers, 10_000)[0].run());
    assert.match(text(), /Still loading Paddle’s form/);
    assert.equal(ownPage(), "/checkout?_ptxn=txn_new");

    const [paddle, ...others] = running(timers, 60_000);
    assert.equal(others.length, 0);
    await act(async () => paddle.run());
    assert.match(text(), /Paddle’s form didn’t load/);
    assert.match(text(), /buy\.paddle\.com/);
    assert.match(text(), /haven’t paid on this page/);
  }));

it("shows a payment made on its own page as paid, when the reader comes back or tries again", async () => {
  const comeBack = () => document.dispatchEvent(new window.Event("visibilitychange"));
  const tryAgain = () =>
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Try again")!
      .click();
  const focusAgain = () => window.dispatchEvent(new window.Event("focus"));
  for (const ask of [comeBack, focusAgain, tryAgain])
    await withCheckout(undefined, async ({ timers, text }) => {
      await act(async () => answerCheck(opened));
      await act(async () => running(timers, 10_000)[0].run());
      await act(async () => running(timers, 60_000)[0].run());
      await act(async () => ask());
      await act(async () => answerCheck({ state: "settled" }));
      assert.match(text(), /You’re subscribed/);
      assert.doesNotMatch(text(), /haven’t paid/);
    });
});

// Catches a dead end: "Try again" found the payment, and then the session ended.
it("lets the reader sign in again when their session ends after they tried again", () =>
  withCheckout(undefined, async ({ timers, text }) => {
    const shownButton = (label: string) =>
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent === label && !button.closest("[inert]")
      )!;
    await act(async () => answerCheck(opened));
    await act(async () => running(timers, 10_000)[0].run());
    await act(async () => running(timers, 60_000)[0].run());
    await act(async () => shownButton("Try again").click());
    await act(async () => answerCheck({ state: "settled" }));
    await refuseCheck(401);
    assert.match(text(), /Sign in again to continue/);
    assert.notEqual(shownButton("Sign in again").getAttribute("aria-busy"), "true");
  }));

it("says seconds for the payment and minutes for the start, and lets go only of the start", () =>
  withCheckout(undefined, async ({ text }) => {
    await act(async () => answerCheck(opened));
    await act(async () => tellPaddleEvent(bound("checkout.completed")));
    assert.match(text(), /Confirming your payment takes a few seconds/);
    assert.doesNotMatch(text(), /close this page/);
    await act(async () => answerCheck({ state: "settled" }));
    assert.match(text(), /Starting your Evermatter takes a few minutes/);
    assert.match(text(), /You can close this page and come back/);
  }));

// Setup does not know that an assistant waits; only the settled payment's answer says so.
it("keeps the page open while an assistant's request waits for it", () =>
  withCheckout("txn_returned", async ({ text }) => {
    const settled = {
      success: true,
      state: "settled",
      redirectUrl: "/exomem/authorize?confirmation=waiting",
    };
    await act(async () => answerCheck(settled));
    assert.match(text(), /Starting your Evermatter takes a few minutes/);
    assert.doesNotMatch(text(), /close this page/);
  }));

it("marks the start as the current step only once the payment is confirmed", () =>
  withCheckout(undefined, async () => {
    const steps = () => [...document.querySelectorAll("ol li")].map((step) => step.textContent);
    const current = () => document.querySelector("ol .stepNow")?.closest("li")?.textContent;
    await act(async () => answerCheck(opened));
    await act(async () => tellPaddleEvent(bound("checkout.completed")));
    assert.equal(current(), "Confirming your payment", steps().join(" | "));
    await act(async () => answerCheck({ state: "settled" }));
    assert.equal(current(), "Starting your Evermatter, a few minutes", steps().join(" | "));
  }));

it("keeps a payment shown as paid when this page's own script fails afterwards", async () => {
  let endScript: (loads: boolean) => void = () => {};
  scriptAnswer = new Promise((resolve) => (endScript = resolve));
  try {
    await withCheckout(undefined, async ({ timers, text }) => {
      await act(async () => answerCheck(opened));
      await act(async () => running(timers, 10_000)[0].run());
      await act(async () => void document.dispatchEvent(new window.Event("visibilitychange")));
      await act(async () => answerCheck({ state: "settled" }));
      await act(async () => endScript(false));
      assert.match(text(), /You’re subscribed/);
    });
  } finally {
    scriptAnswer = null;
  }
});

it("notices a payment made elsewhere also when its own form has loaded late", () =>
  withCheckout(undefined, async ({ timers, text }) => {
    await act(async () => answerCheck(opened));
    await act(async () => running(timers, 10_000)[0].run());
    await act(async () => tellPaddleEvent(bound("checkout.loaded")));
    await act(async () => void document.dispatchEvent(new window.Event("visibilitychange")));
    await act(async () => answerCheck({ state: "settled" }));
    assert.match(text(), /You’re subscribed/);
  }));

it("keeps the limit while Paddle's events say nothing about the form", () =>
  withCheckout(undefined, async ({ timers, text }) => {
    await act(async () => answerCheck(opened));
    await act(async () => tellPaddleEvent(bound("checkout.customer.created")));
    await act(async () => running(timers, 10_000)[0].run());
    assert.match(text(), /Still loading Paddle’s form/);
    await act(async () => running(timers, 60_000)[0].run());
    assert.match(text(), /Paddle’s form didn’t load/);
  }));

it("makes no claim about the payment once Paddle's form was open", () =>
  withCheckout(undefined, async ({ timers, text }) => {
    await act(async () => answerCheck(opened));
    await act(async () => tellPaddleEvent(bound("checkout.payment.initiated")));
    assert.equal(running(timers, 60_000).length, 0);
    await act(async () => tellPaddleEvent({ ...bound("checkout.error"), detail: { odd: true } }));
    assert.match(text(), /Paddle couldn’t open this payment/);
    assert.doesNotMatch(text(), /haven’t paid/);
  }));

it("shows at once that Paddle refused the payment, in Paddle's words", () =>
  withCheckout(undefined, async ({ timers, text }) => {
    await act(async () => answerCheck(opened));
    await act(async () =>
      tellPaddleEvent({ name: "checkout.error", code: "validation", detail: "Invalid request." })
    );
    assert.match(text(), /Paddle couldn’t open this payment/);
    assert.match(text(), /Invalid request\./);
    assert.equal(running(timers, 60_000).length, 0);
  }));

const shownButtons = () =>
  [...document.querySelectorAll("button")].filter((button) => !button.closest("[inert]"));
const cancelled = {
  success: true,
  state: "cancelled",
  checkoutAvailable: true,
  placeReleased: false,
};
function assertCancelled(text: string) {
  assert.match(text, /This payment was cancelled/);
  assert.match(text, /Nothing was charged for it\. You can start a new one\./);
  assert.doesNotMatch(text, /subscribed|Paid|may have reached|Sign in again/);
  assert.equal(ownPage(), undefined);
  assert.deepEqual(
    shownButtons().map((button) => button.textContent),
    ["Subscribe"]
  );
}

it("says that a returned payment was cancelled, also after a reload, and opens a new one", () =>
  withCheckout("txn_returned", async ({ text }) => {
    window.sessionStorage.setItem("exomem-pending-transaction", "txn_returned");
    await act(async () => answerCheck(cancelled));
    assertCancelled(text());
    // A reload asks about the same payment again; it opens none by itself.
    assert.equal(window.location.search, "?checkout_return=txn_returned");
    assert.equal(window.sessionStorage.length, 0);

    await act(async () => shownButtons()[0].click());
    assert.equal(window.location.search, "");
    assert.deepEqual(checksAsked, [
      { tenantId: "tenant-1", transactionId: "txn_returned" },
      { tenantId: "tenant-1" },
    ]);
    await act(async () => answerCheck(opened));
    await act(async () => tellPaddleEvent(bound("checkout.loaded")));
    assert.doesNotMatch(text(), /cancelled/);
  }));

it("says that a returned payment was cancelled also when its check outlasts the deadline", () =>
  withCheckout("txn_returned", async ({ timers, text }) => {
    await act(async () => running(timers)[0].run());
    assert.match(text(), /may have reached Paddle/);
    await act(async () => answerCheck(cancelled));
    assertCancelled(text());
  }));

it("offers no new payment to an account that cannot buy one", () =>
  withCheckout("txn_returned", async ({ text }) => {
    await act(async () => answerCheck({ ...cancelled, checkoutAvailable: false }));
    assert.match(text(), /This payment was cancelled/);
    assert.doesNotMatch(text(), /You can start a new one/);
    assert.deepEqual(
      shownButtons().map((button) => button.textContent),
      ["Go to Home"]
    );
  }));

const buttonLabels = () => shownButtons().map((button) => button.textContent);

it("sends an owner whose unpaid place was released to support, and never to sign in again", async () => {
  const released = { checkoutAvailable: false, placeReleased: true };
  await withCheckout("txn_returned", async ({ text }) => {
    await act(async () => answerCheck({ ...cancelled, ...released }));
    assert.match(text(), /This payment was cancelled/);
    assert.match(text(), /Nothing was charged for it\. Your place is no longer held\./);
    assert.match(text(), /write to support and quote EX-1234/);
    assert.doesNotMatch(text(), /start a new one|Sign in again/);
    assert.deepEqual(buttonLabels(), ["Contact support"]);
  });
  // The same owner opens the setup page again without the payment's address.
  await withCheckout(
    undefined,
    async ({ timers, text }) => {
      assert.match(text(), /Your place is no longer held/);
      assert.match(text(), /Nothing was charged\. To subscribe, write to support/);
      assert.doesNotMatch(text(), /Sign in again/);
      assert.deepEqual(buttonLabels(), ["Contact support"]);
      assert.deepEqual(checksAsked, [], "no checkout is asked for");
      assert.equal(running(timers).length, 0);
    },
    released
  );
});

it("claims nothing about a payment to another account that may not buy", () =>
  withCheckout(
    undefined,
    async ({ text }) => {
      assert.match(text(), /We can’t open a payment for this account/);
      assert.doesNotMatch(text(), /charged|cancelled|Sign in again/);
      assert.deepEqual(buttonLabels(), ["Contact support"]);
    },
    { checkoutAvailable: false, placeReleased: false }
  ));

it("says that this page's own payment was cancelled, also when one click asks twice", () =>
  withCheckout(undefined, async ({ timers, text }) => {
    await act(async () => answerCheck(opened));
    await act(async () => running(timers, 10_000)[0].run());
    await act(async () => running(timers, 60_000)[0].run());
    // The click that brings this window forward is a focus and a press.
    await act(async () => {
      window.dispatchEvent(new window.Event("focus"));
      shownButtons()
        .find((button) => button.textContent === "Try again")!
        .click();
    });
    assert.equal(checksAsked.length, 3);
    await act(async () => answerCheck(cancelled));
    assertCancelled(text());
    assert.equal(running(timers, 5_000).length, 0, "and no reload takes the words away");
    await act(async () => tellPaddleEvent(bound("checkout.loaded")));
    assertCancelled(text());
  }));

const notPaidYet = /subscribed|Paid|cancelled/;

it("says that the payment is being confirmed until our server has it", () =>
  withCheckout(undefined, async ({ text }) => {
    await act(async () => answerCheck(opened));
    await act(async () => tellPaddleEvent(bound("checkout.completed")));
    assert.match(text(), /Confirming your payment/);
    assert.doesNotMatch(text(), notPaidYet);
    await act(async () => answerCheck({ state: "settled" }));
    assert.match(text(), /You’re subscribed/);
  }));

it("says that the payment was cancelled when the server says so after Paddle's form completed", () =>
  withCheckout(undefined, async ({ text }) => {
    await act(async () => answerCheck(opened));
    await act(async () => tellPaddleEvent(bound("checkout.completed")));
    await act(async () => answerCheck(cancelled));
    assertCancelled(text());
  }));

it("offers to check again while the server fails to confirm, and claims nothing", () =>
  withCheckout(undefined, async ({ text }) => {
    await act(async () => answerCheck(opened));
    await act(async () => tellPaddleEvent(bound("checkout.completed")));
    for (const status of [503, 409]) {
      await refuseCheck(status);
      assert.match(text(), /We couldn’t check your payment just now/);
      assert.match(text(), /don’t pay again/);
      assert.doesNotMatch(text(), notPaidYet);
      const asked = checksAsked.length;
      await act(async () =>
        shownButtons()
          .find((button) => button.textContent === "Check again")!
          .click()
      );
      assert.equal(checksAsked.length, asked + 1);
    }
    await act(async () => answerCheck({ state: "settled" }));
    assert.match(text(), /You’re subscribed/);
    assert.doesNotMatch(text(), /Check again/);
  }));

const notFailed = /couldn’t|can’t|don’t pay again|support/;
const paidNotStored = {
  checkoutAvailable: false,
  placeReleased: false,
  confirmingTransactionId: "txn_paid",
};
const pressable = () =>
  shownButtons()
    .filter((button) => !button.disabled)
    .map((button) => button.textContent);
function assertConfirming(text: string) {
  assert.match(text, /Confirming your payment/);
  assert.doesNotMatch(text, notPaidYet);
  assert.doesNotMatch(text, notFailed);
  // The next step is shown, but nothing can be pressed: no checkout and no retry.
  assert.deepEqual(pressable(), []);
}

it("confirms a payment that Paddle has and our records do not, on a return and on a new visit", async () => {
  const confirming = { success: true, state: "confirming" };
  for (const [returned, answer] of [
    ["txn_paid", confirming],
    [undefined, { ...confirming, transactionId: "txn_paid" }],
  ] as const)
    await withCheckout(returned, async ({ timers, text }) => {
      await act(async () => answerCheck(answer));
      assertConfirming(text());
      assert.equal(running(timers).length, 0);
      // It goes on asking about that payment, and never for a new one.
      await act(async () => answerCheck(confirming));
      assertConfirming(text());
      await act(async () => void running(timers, 2_000).at(-1)!.run());
      assert.deepEqual(checksAsked.slice(1), [
        { tenantId: "tenant-1", transactionId: "txn_paid" },
        { tenantId: "tenant-1", transactionId: "txn_paid" },
      ]);
      // After 30 seconds the reader can ask as well.
      await act(async () => running(timers, 30_000).at(-1)!.run());
      assert.match(text(), /Still confirming your payment/);
      assert.deepEqual(pressable(), ["Check again"]);
      await act(async () => answerCheck({ state: "settled" }));
      assert.match(text(), /You’re subscribed/);
    });
});

it("confirms a payment whose check outlasts the deadline, and one made on its own page", async () => {
  await withCheckout("txn_paid", async ({ timers, text }) => {
    await act(async () => running(timers)[0].run());
    await act(async () => answerCheck({ state: "confirming" }));
    assertConfirming(text());
  });
  await withCheckout(undefined, async ({ timers, text }) => {
    await act(async () => answerCheck(opened));
    await act(async () => running(timers, 10_000)[0].run());
    await act(async () => running(timers, 60_000)[0].run());
    await act(async () => void window.dispatchEvent(new window.Event("focus")));
    await act(async () => answerCheck({ state: "confirming" }));
    assertConfirming(text());
  });
});

it("confirms the payment that our records still await, and lets the server decide", async () => {
  await withCheckout(
    undefined,
    async ({ text }) => {
      assertConfirming(text());
      assert.deepEqual(checksAsked, [{ tenantId: "tenant-1", transactionId: "txn_paid" }]);
      await refuseCheck(503);
      assert.match(text(), /We couldn’t check your payment just now/);
      await act(async () =>
        shownButtons()
          .find((button) => button.textContent === "Check again")!
          .click()
      );
      await act(async () => answerCheck({ state: "settled" }));
      assert.match(text(), /You’re subscribed/);
    },
    paidNotStored
  );
  // Neither an unpaid nor a cancelled payment stays "being confirmed".
  for (const [answer, says] of [
    [{ ...opened, state: "open" }, /We can’t open a payment for this account/],
    [{ ...cancelled, checkoutAvailable: false }, /This payment was cancelled/],
  ] as const)
    await withCheckout(
      undefined,
      async ({ text }) => {
        await act(async () => answerCheck(answer));
        assert.match(text(), says);
        assert.doesNotMatch(text(), /onfirming|subscribed|Paid/);
        assert.equal(checksAsked.length, 1);
      },
      paidNotStored
    );
});

it("reads an answer that it does not know as neither paid nor cancelled", () =>
  withCheckout("txn_returned", async ({ text }) => {
    await act(async () => answerCheck({ success: true, state: "something_new" }));
    assert.match(text(), /We couldn’t open the payment/);
    assert.doesNotMatch(text(), /subscribed|Paid|cancelled/);
  }));
