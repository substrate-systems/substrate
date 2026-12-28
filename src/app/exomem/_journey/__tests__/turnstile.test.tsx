import assert from "node:assert/strict";
import { it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { BotCheck, ChallengeError } from "../turnstile";

type Provider = NonNullable<Window["turnstile"]>;
type Widget = { id: string; host: HTMLElement; options: Parameters<Provider["render"]>[1] };

/** A document with Cloudflare's script stood in for; `answers: false` leaves each check open. */
function openPage({ loaded = true, answers = true } = {}) {
  const dom = new JSDOM('<!doctype html><div id="place"></div>', {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  let issued = 0;
  let rendered = 0;
  const widgets: Widget[] = [];
  const provider: Provider = {
    render: (host, options) => {
      const id = `widget-${++rendered}`;
      widgets.push({ id, host, options });
      return id;
    },
    execute: (id) => {
      if (!answers) return;
      const token = `provider-token-${++issued}`;
      queueMicrotask(() => widgets.find((widget) => widget.id === id)?.options.callback(token));
    },
    reset: () => {},
    remove: (id) =>
      void widgets.splice(
        widgets.findIndex((widget) => widget.id === id),
        1
      ),
  };
  if (loaded) window.turnstile = provider;
  return {
    check: new BotCheck("provider-test-key"),
    provider,
    place: document.getElementById("place")!,
    issued: () => issued,
    rendered: () => rendered,
    /** The one widget that the page holds. */
    widget() {
      assert.equal(widgets.length, 1);
      return widgets[0];
    },
    scripts: () => [...document.querySelectorAll("script")],
    /** Ends the request that is running, as the browser does. */
    async answer(outcome: "load" | "error") {
      if (outcome === "load") window.turnstile = provider;
      document.querySelector("script")!.dispatchEvent(new dom.window.Event(outcome));
      await settled();
    },
    close() {
      dom.window.close();
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

/** Lets every promise that is due run; the timers in these tests are not real. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

async function pass(ms: number) {
  mock.timers.tick(ms);
  await settled();
}

async function withPage(
  options: Parameters<typeof openPage>[0],
  test: (page: ReturnType<typeof openPage>) => Promise<void>
) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const page = openPage(options);
  try {
    await test(page);
  } finally {
    // Ends what still runs, so that the next test starts with its own load.
    await pass(60_000);
    page.close();
    mock.timers.reset();
  }
}

const withoutScript = (test: Parameters<typeof withPage>[1]) => withPage({ loaded: false }, test);

it("a load that fails in the background heals by itself", () =>
  withoutScript(async ({ check, answer, scripts, rendered }) => {
    check.prepare();
    await answer("error");
    assert.equal(scripts().length, 0, "a failed script does not stay in the page");
    await pass(500);
    assert.equal(scripts().length, 1);
    await answer("load");
    assert.equal(rendered(), 1);
    assert.equal(await check.token(), "provider-token-1");
  }));

it("a press after every load has failed loads again, and the token comes", () =>
  withoutScript(async ({ check, answer, scripts }) => {
    check.prepare();
    await answer("error");
    await pass(500);
    await answer("error");
    await pass(2_000);
    await answer("error");
    await pass(60_000);
    assert.equal(scripts().length, 0, "the page stops trying by itself");

    const token = check.token();
    await settled();
    assert.equal(scripts().length, 1);
    await answer("load");
    assert.equal(await token, "provider-token-1");
  }));

it("a press gets its refusal in time when the script never answers", () =>
  withoutScript(async ({ check, scripts }) => {
    const refused = assert.rejects(check.token(), ChallengeError);
    await pass(14_999);
    assert.equal(scripts().length, 1);
    await pass(1);
    await refused;
    assert.equal(scripts().length, 0);
  }));

it("a script that arrives after it was given up is used, with one widget", () =>
  withoutScript(async ({ check, provider, rendered, scripts }) => {
    check.prepare();
    await pass(15_000);
    window.turnstile = provider;
    assert.equal(await check.token(), "provider-token-1");
    assert.equal(rendered(), 1);
    assert.equal(scripts().length, 0);
  }));

it("a token is ready before the press, works once, and is replaced when it is too old", () =>
  withPage({}, async ({ check, issued, widget }) => {
    check.use();
    check.prepare();
    check.prepare();
    await settled();
    assert.equal(issued(), 1, "one check runs, however often a person comes back to the field");
    assert.equal(await check.token(), "provider-token-1");
    assert.equal(await check.token(), "provider-token-2", "a retry needs a token of its own");

    check.prepare();
    await settled();
    widget().options["expired-callback"]();
    assert.equal(await check.token(), "provider-token-4", "a slow typist's token was replaced");

    check.prepare();
    await settled();
    // A computer that slept wakes with an old token, and Cloudflare has not said so yet.
    mock.timers.setTime(Date.now() + 5 * 60_000);
    assert.equal(await check.token(), "provider-token-6");
  }));

// Catches a visitor who touched the field once, and whose browser is checked again every few minutes
// for as long as the site is open.
it("replaces a token that is too old only while a field or a step can use it", () =>
  withPage({}, async ({ check, issued, widget }) => {
    const expire = async () => {
      widget().options["expired-callback"]();
      await settled();
    };
    const leave = check.use();
    check.prepare();
    await settled();
    await expire();
    assert.equal(issued(), 2);

    leave();
    await expire();
    assert.equal(issued(), 2);
    assert.equal(widget().options["refresh-expired"], "never", "nor by Cloudflare's script");
    assert.equal(await check.token(), "provider-token-3", "a press still gets one");
  }));

// Catches a check that Cloudflare's script repeats every few seconds after an error, also with no
// field open, and a press that then waits for nothing.
it("starts nothing by itself after an error, and a press starts a new check", () =>
  withPage({ answers: false }, async ({ check, provider, widget }) => {
    let started = 0;
    provider.execute = () => void (started += 1);
    check.prepare();
    await settled();
    assert.equal(widget().options.retry, "never");
    widget().options["error-callback"]();
    await pass(60_000);
    assert.equal(started, 1);

    const token = check.token();
    await settled();
    assert.equal(started, 2);
    widget().options.callback("after the error");
    assert.equal(await token, "after the error");
  }));

it("reports a provider that fails to start, instead of an endless wait, and allows a retry", () =>
  withPage({}, async ({ check, provider }) => {
    const { execute } = provider;
    provider.execute = () => {
      throw new Error("provider failed to start");
    };
    await assert.rejects(check.token(), ChallengeError);
    provider.execute = execute;
    assert.equal(await check.token(), "provider-token-1");
  }));

// Catches a check that never answers: it goes along from the landing into sign-in, and every press
// there waits for the same one.
it("gives up a check that hangs, starts a new one for the next press, and waits for a click", () =>
  withPage({ answers: false }, async ({ check, provider, widget }) => {
    check.prepare();
    await settled();
    const refused = assert.rejects(check.token(), ChallengeError);
    await pass(30_000);
    await refused;

    let started = 0;
    provider.execute = () => void (started += 1);
    const token = check.token();
    await settled();
    assert.equal(started, 1);
    widget().options["before-interactive-callback"]();
    await pass(60_000);
    widget().options.callback("clicked");
    assert.equal(await token, "clicked", "a person may take their time");
  }));

// Catches a check that hangs once the person has clicked, and a count from before a quick click that
// runs on beside the new one.
it("gives up a check that hangs after the person's click, and counts from the click", () =>
  withPage({ answers: false }, async ({ check, place, widget }) => {
    check.offer(place);
    const refused = assert.rejects(check.token(), ChallengeError);
    await settled();
    widget().options["before-interactive-callback"]();
    assert.equal(widget().host, place);
    await pass(500);
    widget().options["before-interactive-callback"]();
    widget().options["after-interactive-callback"]();
    await pass(29_900);
    assert.equal(check.asking(), true, "it may answer yet");
    await pass(100);
    await refused;
    assert.equal(check.asking(), false);
  }));

// Catches a press that waits out a check that hung before it, and then is refused.
it("starts a new check for a press when the running one has been silent for long", () =>
  withPage({ answers: false }, async ({ check, provider, rendered, widget }) => {
    let started = 0;
    provider.execute = () => void (started += 1);
    check.prepare();
    await settled();
    await pass(9_000);
    let token = check.token();
    await settled();
    assert.equal(started, 1, "a check that is only slow may answer yet");
    widget().options.callback("slow");
    assert.equal(await token, "slow");

    check.prepare();
    await settled();
    await pass(10_000);
    token = check.token();
    await settled();
    assert.equal(started, 3);
    await pass(29_000);
    widget().options.callback("new");
    assert.equal(await token, "new", "the new one has its whole time");
    assert.equal(rendered(), 1);
  }));

/** Puts the page behind another one, or in front again. */
function show(visible: boolean) {
  const value = visible ? "visible" : "hidden";
  Object.defineProperty(document, "visibilityState", { configurable: true, value });
}

// Catches a person who looks at another tab during the check, and comes back to a refusal.
it("counts only the time in which the page shows", () =>
  withPage({ answers: false }, async ({ check, widget }) => {
    const token = check.token();
    await settled();
    await pass(29_000);
    show(false);
    await pass(60_000);
    show(true);
    widget().options.callback("after a look elsewhere");
    assert.equal(await token, "after a look elsewhere");

    const refused = assert.rejects(check.token(), ChallengeError);
    await settled();
    await pass(30_000);
    await refused;
  }));

// Catches a click that Cloudflare waits for where nobody can see it, and a check that shows itself
// to a person who has sent nothing yet.
it("a check that wants a click shows in the step that waits for it, and only then", () =>
  withPage({ answers: false }, async ({ check, place, widget }) => {
    const seen: boolean[] = [];
    check.subscribe(() => seen.push(check.asking()));
    check.prepare();
    await settled();
    widget().options["before-interactive-callback"]();
    assert.equal(widget().host.inert, true, "out of sight, and out of the keyboard's way");
    assert.deepEqual(seen, []);

    // The person sends, and the step that opens gives its place a moment later.
    const token = check.token();
    check.offer(place);
    assert.equal(widget().host, place);
    widget().options["before-interactive-callback"]();
    assert.deepEqual(seen, [true]);
    widget().options.callback("clicked");
    assert.equal(await token, "clicked");
    assert.deepEqual(seen, [true, false]);

    check.prepare();
    await settled();
    assert.equal(widget().host.inert, true, "the next check starts out of sight again");
  }));

it("a press is refused when the step with its check goes away", () =>
  withPage({ answers: false }, async ({ check, place, widget }) => {
    check.offer(place);
    const refused = assert.rejects(check.token(), ChallengeError);
    await settled();
    widget().options["before-interactive-callback"]();
    check.offer(null);
    await refused;
  }));
