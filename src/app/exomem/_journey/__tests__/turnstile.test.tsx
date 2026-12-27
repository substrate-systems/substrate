import assert from "node:assert/strict";
import { it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { ChallengeError, useTurnstile } from "../turnstile";

async function mountChallenge({ loaded = true } = {}) {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', { url: "http://localhost" });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  type Options = Parameters<NonNullable<Window["turnstile"]>["render"]>[1];
  let options: Options | undefined;
  let issued = 0;
  let rendered = 0;
  let challenge: ReturnType<typeof useTurnstile> | undefined;
  const provider: NonNullable<Window["turnstile"]> = {
    render: (_container, configuration) => {
      rendered += 1;
      options = configuration;
      return "widget";
    },
    execute: () => {
      const token = `provider-token-${++issued}`;
      queueMicrotask(() => options!.callback(token));
    },
    reset: () => {},
    remove: () => {},
  };
  if (loaded) window.turnstile = provider;
  function Form() {
    challenge = useTurnstile("provider-test-key");
    return createElement("div", { ref: challenge.mount });
  }
  const root = createRoot(document.getElementById("mount")!);
  await act(async () => root.render(createElement(Form)));
  return {
    challenge: challenge!,
    provider,
    issued: () => issued,
    rendered: () => rendered,
    scripts: () => [...document.querySelectorAll("script")],
    /** Ends the request that is running, as the browser does. */
    async answer(outcome: "load" | "error") {
      if (outcome === "load") window.turnstile = provider;
      document.querySelector("script")!.dispatchEvent(new dom.window.Event(outcome));
      await settled();
    },
    expire: () => options!["expired-callback"](),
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

/** Lets every promise that is due run; the timers in these tests are not real. */
const settled = () => act(() => new Promise<void>((resolve) => setImmediate(resolve)));

async function pass(ms: number) {
  mock.timers.tick(ms);
  await settled();
}

async function withoutScript(
  test: (page: Awaited<ReturnType<typeof mountChallenge>>) => Promise<void>
) {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const page = await mountChallenge({ loaded: false });
  try {
    await test(page);
  } finally {
    // Ends what still runs, so that the next test starts with its own load.
    await pass(60_000);
    await page.close();
    mock.timers.reset();
  }
}

it("a load that fails in the background heals by itself", () =>
  withoutScript(async ({ challenge, answer, scripts, rendered }) => {
    await answer("error");
    assert.equal(scripts().length, 0, "a failed script does not stay in the page");
    await pass(500);
    assert.equal(scripts().length, 1);
    await answer("load");
    assert.equal(rendered(), 1);
    assert.equal(await challenge.token(), "provider-token-1");
  }));

it("a press after every load has failed loads again, and the token comes", () =>
  withoutScript(async ({ challenge, answer, scripts }) => {
    await answer("error");
    await pass(500);
    await answer("error");
    await pass(2_000);
    await answer("error");
    await pass(60_000);
    assert.equal(scripts().length, 0, "the page stops trying by itself");

    const token = challenge.token();
    await settled();
    assert.equal(scripts().length, 1);
    await answer("load");
    assert.equal(await token, "provider-token-1");
  }));

it("a press gets its refusal in time when the script never answers", () =>
  withoutScript(async ({ challenge, scripts }) => {
    const refused = assert.rejects(challenge.token(), ChallengeError);
    await pass(14_999);
    assert.equal(scripts().length, 1);
    await pass(1);
    await refused;
    assert.equal(scripts().length, 0);
  }));

it("a script that arrives after it was given up is used, with one widget", () =>
  withoutScript(async ({ challenge, provider, rendered, scripts }) => {
    await pass(15_000);
    window.turnstile = provider;
    assert.equal(await challenge.token(), "provider-token-1");
    assert.equal(rendered(), 1);
    assert.equal(scripts().length, 0);
  }));

it("a form that is gone gets no widget from a later try", () =>
  withoutScript(async ({ challenge, answer, rendered }) => {
    await answer("error");
    await act(async () => challenge.mount(null));
    await pass(500);
    await answer("load");
    assert.equal(rendered(), 0);
  }));

it("a press is refused when the check it waits for goes away", { timeout: 1000 }, async () => {
  const { challenge, provider, close } = await mountChallenge();
  try {
    provider.execute = () => {};
    const refused = assert.rejects(challenge.token(), ChallengeError);
    await settled();
    await act(async () => challenge.mount(null));
    await refused;
  } finally {
    await close();
  }
});

it("prepares a token before submit and replaces it when a slow typist's token expires", async () => {
  const { challenge, issued, expire, close } = await mountChallenge();
  try {
    assert.equal(issued(), 0, "initial page load must not run the challenge");
    await act(async () => {
      await challenge.start();
    });
    assert.equal(issued(), 1, "typing must prepare a token before submit");
    assert.equal(await challenge.token(), "provider-token-1");
    await act(async () => expire());
    assert.equal(
      await challenge.token(),
      "provider-token-2",
      "submit must never use the expired token"
    );
    challenge.reset();
    assert.equal(
      await challenge.token(),
      "provider-token-3",
      "a retry needs a token that has not been spent"
    );
  } finally {
    await close();
  }
});

it(
  "reports a provider startup failure instead of leaving Sending pending, and allows retry",
  { timeout: 1000 },
  async () => {
    const { challenge, provider, close } = await mountChallenge();
    const execute = provider.execute;
    try {
      provider.execute = () => {
        throw new Error("provider failed to start");
      };
      await assert.rejects(challenge.token(), ChallengeError);
      provider.execute = execute;
      assert.equal(await challenge.token(), "provider-token-1");
    } finally {
      await close();
    }
  }
);
