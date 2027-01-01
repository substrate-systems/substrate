import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, StrictMode, type ReactElement, type ReactNode } from "react";
import { EXOMEM_SIGN_IN_EVENT_KEY } from "@/lib/exomem-hosted/hosted-browser";
import { OWNER_SIGN_IN_TTL_MS, SIGN_IN_CODE_MAX_ATTEMPTS } from "@/lib/exomem/access-limits";
import {
  codeCopy,
  emailCheckCopy,
  failureCopy,
  limitedCopy,
  offlineCopy,
  sentCopy,
  startCopy,
} from "../copy";

// The start flow runs for real against a stubbed /api/evermatter/access/start. Stylesheets, the drawn
// field, tiles, wordmark and theme control are stood in for, since this runner loads no CSS.
// Cloudflare's widget is stood in for too: it is not ours, and its token is not the question.
before(() => {
  for (const path of [
    "../journey.module.css",
    "../EmailField.module.css",
    "../../landing/base.module.css",
    "../../landing/Header.module.css",
    "../../_factors/factors.module.css",
    "../../../../components/exomem/phone.module.css",
    "../../../../components/exomem/Button.module.css",
    "../../../../components/exomem/TextField.module.css",
    "../../../../components/exomem/Notice.module.css",
    "../../../../components/exomem/Transitions.module.css",
    "../../../../components/exomem/SegmentedSwitch.module.css",
    "../../../../components/exomem/CodeSlots.module.css",
  ])
    mock.module(path, { defaultExport: {} });
  for (const [path, name] of [
    ["../../../../components/exomem/FlowField", "FlowField"],
    ["../../../../components/exomem/PairedTiles", "PairedTiles"],
    ["../../../../components/exomem/Wordmark", "Wordmark"],
    ["../../../../components/exomem/ThemeToggle", "ThemeToggle"],
    ["../../../../components/exomem/Mark", "Mark"],
  ])
    mock.module(path, { namedExports: { [name]: () => null } });
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
  mock.module("../turnstile", {
    namedExports: {
      ChallengeError: class ChallengeError extends Error {},
      botCheck: { prepare() {}, token: async () => "token" },
      useBotCheck: () => ({ place: () => {}, asking: false }),
    },
  });
});
after(() => mock.reset());

type Answer = { status: number; body: Record<string, unknown> };

const FLOW = {
  reviewerEnabled: false,
  statusPageUrl: "https://status.example.test/",
  passkeys: { signIn: false, here: false },
};

/** The start flow on the web sign-in page. */
async function webFlow() {
  const { StartFlow } = await import("../start-flow");
  return createElement(StartFlow, { ...FLOW, context: { kind: "web" }, frame: {} });
}

/** Renders the start flow, types an address and submits it; the server answers as `answer`. */
async function submitAddress(answer: Answer) {
  const start = await open(answer, webFlow);
  await start.submit("person@example.com");
  return start;
}

/** Renders a page of the start flow in a browser tab; the server answers as `answer`. */
async function open(answer: Answer, makeFlow: () => Promise<ReactElement>) {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/start",
    // A visible tab, so a check that only polls while visible cannot hide from the test.
    pretendToBeVisual: true,
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  let sessionChecks = 0;
  let healthChecks = 0;
  let healthy = false;
  let held: Promise<void> | undefined;
  const codesTried: string[] = [];
  const addressesSent: string[] = [];
  const addressesDropped: string[] = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/evermatter/access/start")) {
        const { email } = JSON.parse(String(init?.body));
        const signal = init!.signal!;
        addressesSent.push(email);
        const dropped = new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason))
        );
        await Promise.race([held, dropped]).catch((reason) => {
          addressesDropped.push(email);
          throw reason;
        });
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      }
      if (String(url).endsWith("/api/evermatter/access/session")) sessionChecks += 1;
      if (String(url).endsWith("/api/evermatter/access/magic-link/code")) {
        codesTried.push(JSON.parse(String(init?.body)).code);
        return new Response(JSON.stringify({ status: "code_refused" }), { status: 401 });
      }
      if (String(url).endsWith("/healthz")) {
        healthChecks += 1;
        return new Response(JSON.stringify({ ok: healthy }), { status: healthy ? 200 : 503 });
      }
      return new Response("{}", { status: 404 });
    },
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  // React DOM reads the browser it runs in when it loads, so it loads after the globals.
  const { createRoot } = await import("react-dom/client");
  const flow = await makeFlow();
  let root = createRoot(document.getElementById("mount")!);
  const render = () => act(async () => root.render(flow));
  await render();
  return {
    page: () => document.body.textContent ?? "",
    /** Lets the page do what it does by itself after it opens, one step after another. */
    async settle() {
      for (let step = 0; step < 5; step += 1)
        await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    },
    healthChecks: () => healthChecks,
    /** What the server answers from now on, to the page's own read and to a request for an email. */
    recover(next: Answer) {
      healthy = true;
      Object.assign(answer, next);
    },
    /** Keeps every request for an email waiting until the returned function runs. */
    hold() {
      let release = () => {};
      held = new Promise((resolve) => (release = resolve));
      return release;
    },
    /** Types an address without sending it. */
    async type(address: string) {
      const input = document.querySelector<HTMLInputElement>('input[name="email"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
          input,
          address
        );
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
    },
    async submit(address: string) {
      await this.type(address);
      await this.send();
    },
    /** Presses the form's button, or Enter in its field. */
    async send() {
      await act(async () => {
        document.querySelector("form")!.requestSubmit();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
    input: () => document.querySelector<HTMLInputElement>('input[name="email"]'),
    codeInput: () => document.querySelector<HTMLInputElement>('input[name="code"]'),
    focused: () => document.activeElement,
    sessionChecks: () => sessionChecks,
    codesTried: () => codesTried,
    addressesSent: () => addressesSent,
    /** The addresses whose request the page ended before its answer. */
    addressesDropped: () => addressesDropped,
    /** Types into the code slots' one field, as a keyboard, a paste or autofill does. */
    async typeCode(value: string) {
      const field = document.querySelector<HTMLInputElement>('input[name="code"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
          field,
          value
        );
        field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        await new Promise((resolve) => setImmediate(resolve));
      });
      await act(async () => new Promise((resolve) => setImmediate(resolve)));
    },
    /** Renders the flow again with the same props, as a parent's update does. */
    async rerender() {
      await act(async () => root.render(createElement(flow.type, flow.props as object)));
    },
    /** Opens the page again in the same tab, as a reload does: only the tab's storage is kept. */
    async reload() {
      await act(async () => root.unmount());
      root = createRoot(document.getElementById("mount")!);
      await render();
    },
    async close() {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

// A person who fixes a typo inside a minute is refused by the browser limit, not the address
// limit. The page used to tell them "we already emailed this address" when nothing was sent.
for (const limit of ["browser", "ip"] as const) {
  it(`says that nothing was sent, and not that the address was emailed, when the ${limit} limit refused`, async () => {
    const start = await submitAddress({
      status: 202,
      body: {
        success: true,
        status: "if_eligible_email_sent",
        retryAfterSeconds: 59,
        limitedBy: limit,
        retryLimited: true,
      },
    });
    try {
      assert.ok(start.page().includes(limitedCopy.lede[limit]), start.page());
      assert.ok(start.page().includes(limitedCopy.wait("in about 1 minute")), start.page());
      assert.equal(start.page().includes("emailed"), false, start.page());
    } finally {
      await start.close();
    }
  });
}

// The code is the only way in, so both steps that wait for the email carry the field, and a phone
// fills it from the message.
for (const [step, body] of [
  ["sent", { success: true, status: "if_eligible_email_sent", retryAfterSeconds: 59 }],
  [
    "rate-limited",
    {
      success: true,
      status: "if_eligible_email_sent",
      retryAfterSeconds: 59,
      limitedBy: "browser",
      retryLimited: true,
    },
  ],
] as const) {
  it(`offers the emailed code on the ${step} step`, async () => {
    const start = await submitAddress({ status: 202, body });
    try {
      assert.equal(start.codeInput()?.getAttribute("aria-label"), codeCopy.label);
      assert.equal(start.codeInput()?.getAttribute("autocomplete"), "one-time-code");
      assert.equal(start.codeInput()?.getAttribute("inputmode"), "numeric");
    } finally {
      await start.close();
    }
  });
}

it("puts the cursor back in the address field when the server cannot use the address", async () => {
  const start = await submitAddress({ status: 400, body: { error: "invalid_email" } });
  try {
    assert.ok(start.page().includes(failureCopy.invalidEmail), start.page());
    assert.equal(start.focused(), start.input());
  } finally {
    await start.close();
  }
});

/** The words that the address field is described by, or null while it is taken as right. */
function fieldSays(start: Awaited<ReturnType<typeof open>>): string | null {
  const field = start.input()!;
  const line = document.getElementById(field.getAttribute("aria-describedby") ?? "");
  assert.equal(
    field.getAttribute("aria-invalid") === "true",
    line !== null,
    "marked and described"
  );
  return line?.textContent ?? null;
}

// Catches an address that the page knows is wrong and still sends, or refuses without a word.
it("says what is wrong with an address, puts the cursor in it, and sends nothing", async () => {
  const start = await open({ status: 202, body: { retryAfterSeconds: 59 } }, webFlow);
  try {
    for (const [address, words] of [
      ["", emailCheckCopy.empty],
      ["person", emailCheckCopy.noAt],
      ["person@example", emailCheckCopy.noEnding],
    ] as const) {
      await start.submit(address);
      assert.equal(fieldSays(start), words);
      assert.equal(start.focused(), start.input());
    }
    assert.deepEqual(start.addressesSent(), []);
    await start.type("person@example.com");
    assert.equal(start.input()!.getAttribute("aria-invalid"), null, "good news shows at once");
  } finally {
    await start.close();
  }
});

// Catches a shake without words: the browser's own check knows more than ours.
it("says so too when only the browser refuses the address", async () => {
  const start = await open({ status: 202, body: { retryAfterSeconds: 59 } }, webFlow);
  try {
    Object.assign(start.input()!, { checkValidity: () => false });
    await start.submit("person@example.com");
    assert.equal(fieldSays(start), failureCopy.invalidEmail);
    assert.equal(start.focused(), start.input());
    assert.deepEqual(start.addressesSent(), []);
  } finally {
    await start.close();
  }
});

// Catches a suggestion that nobody could read before a double click sent the mistyped address, and
// one that keeps a person from an address that is right after all.
it("holds back an address that looks mistyped, and sends it on the press after the person read why", async () => {
  const start = await open(
    { status: 202, body: { retryAfterSeconds: 59, limitedBy: null } },
    webFlow
  );
  try {
    await start.submit("person@gmial.com");
    assert.ok(start.page().includes("person@gmail.com"), start.page());
    assert.equal(start.input()!.getAttribute("aria-invalid"), null, "a guess is not a fault");
    await start.send();
    assert.deepEqual(start.addressesSent(), [], "the second click of a double click sends nothing");
    await new Promise((resolve) => setTimeout(resolve, 550));
    await start.send();
    assert.deepEqual(start.addressesSent(), ["person@gmial.com"]);
  } finally {
    await start.close();
  }
});

it("takes the address it suggests, and sends that one", async () => {
  const start = await open(
    { status: 202, body: { retryAfterSeconds: 59, limitedBy: null } },
    webFlow
  );
  try {
    await start.submit("person@gmial.com");
    const suggestion = [...document.querySelectorAll("form button")].find(
      (button) => button.textContent === "person@gmail.com"
    ) as HTMLElement;
    await act(async () => suggestion.click());
    assert.equal(start.input()!.value, "person@gmail.com");
    assert.equal(start.focused(), start.input());
    await start.send();
    assert.deepEqual(start.addressesSent(), ["person@gmail.com"]);
  } finally {
    await start.close();
  }
});

// Catches a step that waits for the server, one that says "Sent" before it is, and a code typed
// early that is lost or goes out before its email.
it("opens the code step with the press, and says that it sends until the server has answered", async () => {
  const start = await open({ status: 202, body: { retryAfterSeconds: 59 } }, webFlow);
  try {
    const release = start.hold();
    await start.submit("person@example.com");
    assert.equal(start.focused(), start.codeInput());
    assert.ok(start.page().includes(sentCopy.sendingTo), start.page());
    assert.ok(start.page().includes(sentCopy.sending), start.page());
    assert.equal(start.page().includes(sentCopy.sentTo), false, start.page());
    await start.typeCode("418290");
    assert.deepEqual(start.codesTried(), []);

    release();
    await start.settle();
    assert.ok(start.page().includes(sentCopy.sentTo), start.page());
    assert.deepEqual(start.codesTried(), ["418290"]);
    assert.deepEqual(start.addressesSent(), ["person@example.com"]);
  } finally {
    await start.close();
  }
});

it("goes back to the form, with the address and the reason, when the bot check was refused", async () => {
  const start = await submitAddress({ status: 400, body: { error: "challenge_failed" } });
  try {
    assert.equal(start.input()?.value, "person@example.com");
    assert.ok(start.page().includes(failureCopy.challenge), start.page());
    assert.equal(start.focused()?.textContent, startCopy.web.title);
  } finally {
    await start.close();
  }
});

const press = (label: string) =>
  act(async () =>
    [...document.querySelectorAll("button")].find((button) => button.textContent === label)!.click()
  );
const change = () => press(sentCopy.change);

it("stays with the address when the person changes it before the server has answered", async () => {
  const start = await open({ status: 202, body: { retryAfterSeconds: 59 } }, webFlow);
  try {
    const release = start.hold();
    await start.submit("person@example.com");
    await change();
    release();
    await start.settle();
    assert.equal(start.focused(), start.input());
    assert.equal(start.input()!.value, "person@example.com");
  } finally {
    await start.close();
  }
});

// Catches a late answer for the earlier address: its cookie would replace the one that the newer
// email's code needs. Also a step that then says that nothing was sent, which nobody can know.
for (const [way, leave] of [
  ["changes the address", change],
  ["leaves the page", (start: Awaited<ReturnType<typeof open>>) => start.reload()],
] as const) {
  it(`drops the request, and says nothing of it, when the person ${way} during the send`, async () => {
    const start = await open({ status: 202, body: { retryAfterSeconds: 59 } }, webFlow);
    try {
      const release = start.hold();
      await start.submit("typo@example.com");
      await leave(start);
      await start.settle();
      assert.deepEqual(start.addressesDropped(), ["typo@example.com"]);
      assert.equal(start.page().includes(failureCopy.challenge), false, start.page());
      assert.ok(start.page().includes(startCopy.web.lede), start.page());

      release();
      await start.submit("person@example.com");
      await start.settle();
      assert.ok(start.page().includes(sentCopy.sentTo), start.page());
      assert.deepEqual(start.addressesDropped(), ["typo@example.com"]);
      assert.deepEqual(start.addressesSent(), ["typo@example.com", "person@example.com"]);
    } finally {
      await start.close();
    }
  });
}

// Catches a person who types the code of the email that the dropped request still brought, and only
// reads that it is wrong.
it("says what to do if a code fails after a dropped request, until an email goes out", async () => {
  const answer = { status: 202, body: { retryAfterSeconds: 59, limitedBy: "browser" } };
  const start = await open(answer, webFlow);
  try {
    const release = start.hold();
    await start.submit("typo@example.com");
    await change();
    release();
    await start.submit("person@example.com");
    await start.settle();
    assert.ok(start.page().includes(limitedCopy.ledeCodeInDoubt.browser), start.page());

    await press(sentCopy.differentEmail);
    start.recover({ status: 202, body: { retryAfterSeconds: 59 } });
    await start.submit("person@example.com");
    await start.settle();
    assert.ok(start.page().includes(sentCopy.sentTo), start.page());

    await change();
    start.recover({ status: 202, body: { retryAfterSeconds: 59, limitedBy: "browser" } });
    await start.submit("person@example.com");
    await start.settle();
    assert.ok(start.page().includes(limitedCopy.lede.browser), start.page());
    assert.equal(start.page().includes(limitedCopy.ledeCodeInDoubt.browser), false, start.page());
  } finally {
    await start.close();
  }
});

/** The unreachable step, with its clock in the test's hands. */
async function unreachable(
  test: (
    start: Awaited<ReturnType<typeof open>>,
    pass: (seconds: number) => Promise<void>
  ) => Promise<void>
) {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  const start = await submitAddress({ status: 503, body: {} });
  // Each second the step sets its next timer, so the clock goes on second by second.
  const pass = async (seconds: number) => {
    for (let second = 0; second < seconds; second += 1)
      await act(async () => {
        mock.timers.tick(1000);
        for (let turn = 0; turn < 5; turn += 1)
          await new Promise((resolve) => setImmediate(resolve));
      });
  };
  try {
    await test(start, pass);
  } finally {
    mock.timers.reset();
    Reflect.deleteProperty(navigator, "onLine");
    await start.close();
  }
}

async function tryNow() {
  await act(async () => {
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Try now")!
      .click();
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  });
}

/** Reports the connection as the browser does. */
async function connection(online: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: online });
  await act(async () => {
    window.dispatchEvent(new window.Event(online ? "online" : "offline"));
  });
}

// Catches a wait that stays a minute long after the connection is back, because one read failed.
it("says that the browser is offline, and reads the server soon and often once it is back", async () => {
  await unreachable(async (start, pass) => {
    await connection(false);
    assert.ok(start.page().includes(offlineCopy.title), start.page());
    assert.ok(start.page().includes(offlineCopy.waiting), start.page());
    assert.equal(start.page().includes("Trying again in"), false, start.page());
    await connection(true);
    assert.ok(start.page().includes("Trying again in"), start.page());

    // The step's timers ran on the real clock until here; the person's next failed try restarts them.
    mock.timers.enable({ apis: ["setTimeout"] });
    await tryNow();
    const first = start.healthChecks();
    await pass(8 + 16);
    assert.equal(start.healthChecks() - first, 2, "the waits grow");
    await connection(true);
    await pass(1);
    assert.equal(start.healthChecks() - first, 3, "a connection that comes back is read at once");
    await pass(16);
    assert.equal(start.healthChecks() - first, 4, "and the waits start again");
    start.recover({ status: 202, body: { retryAfterSeconds: 59, limitedBy: null } });
    await connection(true);
    await pass(1);
    assert.ok(start.page().includes(startCopy.web.title), start.page());
    assert.equal(start.input()!.value, "person@example.com");
  });
});

// Catches a page that goes back to the form while the person's own retry still runs, which leaves
// the bot check without its place and the retry without an answer.
it("leaves the step to the person's own retry while that runs", async () => {
  await unreachable(async (start, pass) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const release = start.hold();
    start.recover({ status: 202, body: { retryAfterSeconds: 59, limitedBy: null } });
    await tryNow();
    assert.equal(start.page().includes("Trying again in"), false, "no countdown runs");
    // Words in its place, so that the button under the line holds still.
    assert.ok(start.page().includes("Trying again now."), start.page());
    // Longer than the first wait of the countdown, and shorter than the 15 s that a request gets.
    await pass(12);
    assert.equal(start.healthChecks(), 0);
    assert.ok(start.page().includes("We can’t reach Evermatter"), start.page());
    release();
    await pass(1);
    assert.ok(start.page().includes(sentCopy.title), start.page());
  });
});

// A "check your email" tab left open asked the server every 3 seconds, about 21,500 billed
// calls a day. Only a sign-in in this browser moves the tab on, so it asks when the step opens,
// when another tab announces a sign-in, and when the person comes back to it.
it("asks whether the person signed in only on those events, never on a timer", async () => {
  const start = await submitAddress({
    status: 202,
    body: { success: true, status: "if_eligible_email_sent", retryAfterSeconds: 59 },
  });
  const settle = (ms = 0) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
  try {
    await settle();
    assert.equal(start.sessionChecks(), 1, "the step opens with one check");
    await settle(3_200);
    assert.equal(start.sessionChecks(), 1, "no timed check");
    await act(async () => {
      window.dispatchEvent(new window.StorageEvent("storage", { key: EXOMEM_SIGN_IN_EVENT_KEY }));
    });
    await settle();
    assert.equal(start.sessionChecks(), 2, "another tab's sign-in checks at once");
    await act(async () => {
      window.dispatchEvent(new window.Event("focus"));
    });
    await settle();
    assert.equal(start.sessionChecks(), 3, "returning to the tab checks");
  } finally {
    await start.close();
  }
});

// Safari 16.4, Chrome 111 and Firefox 111 have no AbortSignal.any. Catches a use of it that ends the
// request for an email before it leaves, or the check for a sign-in without a word.
it("sends, and checks for a sign-in, in a browser without AbortSignal.any", async () => {
  const any = Object.getOwnPropertyDescriptor(AbortSignal, "any")!;
  Reflect.deleteProperty(AbortSignal, "any");
  try {
    const start = await submitAddress({ status: 202, body: { retryAfterSeconds: 59 } });
    try {
      await start.settle();
      assert.deepEqual(start.addressesSent(), ["person@example.com"]);
      assert.ok(start.page().includes(sentCopy.sentTo), start.page());
      assert.equal(start.sessionChecks(), 1);
    } finally {
      await start.close();
    }
  } finally {
    Object.defineProperty(AbortSignal, "any", any);
  }
});

// Catches a code step that waits for a button that is no longer there, a refusal that leaves the
// wrong digits in the slots, and a page that lets a sixth try run when no code can work.
it("sends the code on the sixth digit, clears a refused one, and stops after the last try", async () => {
  const start = await submitAddress({
    status: 202,
    body: { success: true, status: "if_eligible_email_sent", retryAfterSeconds: 0 },
  });
  try {
    await start.typeCode("41829");
    assert.deepEqual(start.codesTried(), [], "five digits send nothing");
    await start.typeCode("418 290");
    assert.deepEqual(start.codesTried(), ["418290"]);
    assert.ok(start.page().includes(codeCopy.wrong), start.page());
    assert.equal(start.codeInput()?.value, "");
    for (let tries = 1; tries < SIGN_IN_CODE_MAX_ATTEMPTS; tries += 1)
      await start.typeCode("418290");
    assert.equal(start.codesTried().length, SIGN_IN_CODE_MAX_ATTEMPTS);
    assert.ok(start.page().includes(codeCopy.spent.tries), start.page());
    assert.equal(start.codeInput(), null, "no field takes another code");
    assert.equal(start.focused()?.textContent, sentCopy.resend, "the focus moves to the way on");
  } finally {
    await start.close();
  }
});

// Catches a person whose every code is refused because a failure budget is spent, which the server
// never says, left with no way to the unlock; and a first typo that already sends them to support.
it("names support once codes from two emails were refused, and not after one", async () => {
  const start = await submitAddress({
    status: 202,
    body: { success: true, status: "if_eligible_email_sent", retryAfterSeconds: 0 },
  });
  try {
    await start.typeCode("418290");
    assert.ok(start.page().includes(codeCopy.wrong), start.page());
    assert.equal(start.page().includes(codeCopy.support), false, "one email's refusal is a typo");
    // A later send: a new email, so a new send time.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const resend = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === sentCopy.resend
    )!;
    await act(async () => {
      resend.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await start.typeCode("418290");
    const support = [...document.querySelectorAll("a")].find(
      (link) => link.textContent === codeCopy.support
    );
    assert.equal(support?.getAttribute("href"), "/exomem/support");
    assert.ok(
      start
        .codeInput()
        ?.getAttribute("aria-describedby")
        ?.split(" ")
        .includes(support!.closest("p")!.id),
      "the field's description includes the support line"
    );
  } finally {
    await start.close();
  }
});

// Catches a reload, or a return to the tab, that drops the person back on the empty form while the
// emailed code still works, and a reload that gives back the tries the server already counted.
it("opens the code step again after a reload, with the address and the tries already spent", async () => {
  const start = await submitAddress({
    status: 202,
    body: { success: true, status: "if_eligible_email_sent", retryAfterSeconds: 0 },
  });
  try {
    for (let tries = 1; tries < SIGN_IN_CODE_MAX_ATTEMPTS; tries += 1)
      await start.typeCode("418290");
    await start.reload();
    assert.ok(start.codeInput(), start.page());
    assert.ok(start.page().includes("person@example.com"), start.page());
    await start.typeCode("418290");
    assert.ok(start.page().includes(codeCopy.spent.tries), start.page());
  } finally {
    await start.close();
  }
});

// Catches a restore decision read again on every render: the stored step appears once the email
// is sent and lapses with the clock, so a parent's re-render swapped the steps for a new mount and
// dropped the person back on the empty form.
it("keeps the code step through re-renders, also once its code has expired", async () => {
  const start = await submitAddress({
    status: 202,
    body: { success: true, status: "if_eligible_email_sent", retryAfterSeconds: 0 },
  });
  const realNow = Date.now;
  try {
    await start.rerender();
    const later = realNow() + OWNER_SIGN_IN_TTL_MS + 1_000;
    Date.now = () => later;
    await start.rerender();
    assert.ok(start.codeInput(), start.page());
    assert.equal(start.input(), null, start.page());
  } finally {
    Date.now = realNow;
    await start.close();
  }
});

// Catches a code that the page still sends after the window's browser proof has lapsed, where
// every answer would be a refusal that says nothing about why.
it("says the code has expired once its time from the send has passed, and sends nothing", async () => {
  const start = await submitAddress({
    status: 202,
    body: { success: true, status: "if_eligible_email_sent", retryAfterSeconds: 0 },
  });
  const realNow = Date.now;
  try {
    const later = realNow() + OWNER_SIGN_IN_TTL_MS + 1_000;
    Date.now = () => later;
    await start.typeCode("418290");
    assert.deepEqual(start.codesTried(), []);
    assert.ok(start.page().includes(codeCopy.spent.expired), start.page());
    assert.equal(start.codeInput(), null, "no field takes another code");
  } finally {
    Date.now = realNow;
    await start.close();
  }
});

const SENT = {
  status: 202,
  body: { success: true, status: "if_eligible_email_sent", retryAfterSeconds: 59 },
};

// An address typed on the landing page reaches this tab's sign-in page through its storage. One
// email goes out for it: React mounts a page twice in development, and a reload mounts it again.
it("asks for one code for an address from the landing page, and for none on a reload", async () => {
  const start = await open(SENT, async () => {
    const { handOverAddress } = await import("../start-handover");
    const { saveCodeStep } = await import("../code-step-store");
    const { default: SignInClient } = await import("../../(site)/sign-in/sign-in-client");
    const now = Date.now();
    saveCodeStep({
      email: "earlier@example.com",
      sentAt: now,
      retryAt: now,
      formNonce: null,
      tries: 0,
    });
    handOverAddress("typed@example.com");
    const page = createElement(SignInClient, { ...FLOW, existingSessionDestination: null });
    return createElement(StrictMode, null, page);
  });
  try {
    await start.settle();
    assert.deepEqual(start.addressesSent(), ["typed@example.com"]);
    assert.ok(start.page().includes("typed@example.com"), start.page());
    assert.equal(start.codeInput()?.getAttribute("aria-label"), codeCopy.label);

    await start.reload();
    await start.settle();
    assert.deepEqual(start.addressesSent(), ["typed@example.com"]);
    assert.ok(start.page().includes("typed@example.com"), start.page());
  } finally {
    await start.close();
  }
});

// The server keeps the earlier code good when it refuses a request, so the tab must keep its step.
it("a refused address from the landing page leaves the earlier code step for a reload", async () => {
  const refused = { status: 202, body: { ...SENT.body, limitedBy: "browser" } };
  const start = await open(refused, async () => {
    const { handOverAddress } = await import("../start-handover");
    const { saveCodeStep } = await import("../code-step-store");
    const { default: SignInClient } = await import("../../(site)/sign-in/sign-in-client");
    const now = Date.now();
    saveCodeStep({
      email: "earlier@example.com",
      sentAt: now,
      retryAt: now,
      formNonce: null,
      tries: 0,
    });
    handOverAddress("typed@example.com");
    return createElement(SignInClient, { ...FLOW, existingSessionDestination: null });
  });
  try {
    await start.settle();
    assert.deepEqual(start.addressesSent(), ["typed@example.com"]);
    assert.ok(start.page().includes(limitedCopy.title.browser), start.page());

    await start.reload();
    await start.settle();
    assert.deepEqual(start.addressesSent(), ["typed@example.com"]);
    assert.ok(start.page().includes("earlier@example.com"), start.page());
  } finally {
    await start.close();
  }
});

it("an address from the landing page that is over two minutes old sends nothing and is gone", async () => {
  const key = "evermatter-start-address";
  const start = await open(SENT, async () => {
    const { handOverAddress } = await import("../start-handover");
    const { default: SignInClient } = await import("../../(site)/sign-in/sign-in-client");
    handOverAddress("typed@example.com");
    const kept = JSON.parse(window.sessionStorage.getItem(key) ?? "null") as { at: number };
    window.sessionStorage.setItem(key, JSON.stringify({ ...kept, at: kept.at - 121_000 }));
    return createElement(SignInClient, { ...FLOW, existingSessionDestination: null });
  });
  try {
    await start.settle();
    assert.deepEqual(start.addressesSent(), []);
    assert.equal((start.input() as HTMLInputElement).value, "");
    assert.equal(window.sessionStorage.getItem(key), null);
  } finally {
    await start.close();
  }
});

it("an app's consent page sends nothing for an address from the landing page", async () => {
  const start = await open(SENT, async () => {
    const { handOverAddress } = await import("../start-handover");
    const { StartFlow } = await import("../start-flow");
    handOverAddress("typed@example.com");
    return createElement(StartFlow, {
      ...FLOW,
      context: { kind: "app", app: "An app", nonce: "nonce", requestLife: "10 minutes" },
      frame: {},
    });
  });
  try {
    await start.settle();
    assert.deepEqual(start.addressesSent(), []);
    assert.equal((start.input() as HTMLInputElement).value, "");
  } finally {
    await start.close();
  }
});
