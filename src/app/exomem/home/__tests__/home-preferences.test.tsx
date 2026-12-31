import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
import { ASSISTANTS, fieldsFor } from "../assistant-instructions";
import { BILLING, home, NONE, OWNER } from "./home-fixture";

function levels(revision: string, conversation: string) {
  return {
    state: "live",
    writable: true,
    revision,
    levels: {
      conversation: { level: conversation, source: "preference:context" },
      coding: { level: "balanced", source: "default" },
    },
  };
}

function choice(label: string, group = "chat apps") {
  const options = document.querySelectorAll<HTMLButtonElement>(
    `[role="group"][aria-label$="${group}"] button`
  );
  const button = [...options].find((option) => option.textContent === label);
  assert.ok(button, `${label} for ${group}`);
  return button;
}

it("a save, a conflict and a failed retry keep copied instructions on the confirmed level", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = Promise.withResolvers<Response>();
  const writes: unknown[] = [];
  await home(NONE, undefined, undefined, undefined, {
    channelOn: true,
    intercept(path, init) {
      if (path !== "/api/evermatter/cloud/home/levels") return;
      if (init?.method === "GET") return Promise.resolve(Response.json(levels("old", "maximal")));
      writes.push({ method: init?.method, ...JSON.parse(String(init?.body)) });
      if (writes.length === 1) return first.promise;
      if (writes.length === 2)
        return Promise.resolve(
          Response.json(
            { current: levels("remote", "off"), error: { code: "PREFERENCE_CONFLICT" } },
            { status: 409 }
          )
        );
      return Promise.reject(new Error("offline"));
    },
  });
  const assistant = ASSISTANTS.find((app) => app.id === "claude-ai")!;
  let clipboard = "";
  Object.assign(navigator, {
    clipboard: {
      async writeText(text: string) {
        clipboard = text;
      },
    },
  });
  async function checkInstructions(label: "Light" | "Off") {
    assert.equal(choice(label).getAttribute("aria-pressed"), "true");
    assert.equal(choice("Balanced", "coding agents").getAttribute("aria-pressed"), "true");
    const copy = document.querySelector<HTMLButtonElement>(
      `button[aria-label="Copy the ${assistant.name} instructions"]`
    );
    assert.ok(copy);
    clipboard = "";
    await act(async () => copy.click());
    assert.equal(clipboard, fieldsFor(assistant, label === "Light" ? "light" : "off")[0]);
    await act(async () => t.mock.timers.tick(3000));
  }
  await act(async () => choice("Light").click());
  await act(async () => choice("Off", "coding agents").click());
  assert.equal(writes.length, 1);
  await act(async () => first.resolve(Response.json(levels("saved", "light"))));
  await checkInstructions("Light");
  await act(async () => choice("Balanced").click());
  await checkInstructions("Off");
  await act(async () => choice("Maximal").click());
  assert.ok(
    [...document.querySelectorAll('[aria-live="polite"]')].some((node) =>
      node.textContent?.includes("didn’t finish")
    )
  );
  await checkInstructions("Off");
  assert.deepEqual(writes, [
    { method: "PUT", context: "conversation", level: "light", expected_revision: "old" },
    { method: "PUT", context: "conversation", level: "balanced", expected_revision: "saved" },
    { method: "PUT", context: "conversation", level: "maximal", expected_revision: "remote" },
  ]);
});

it("changing one app to coding applies its level only after the app change saves", async () => {
  const app = {
    id: "editor",
    displayName: "Editor",
    kind: "local",
    context: "conversation",
    redirectHosts: [],
    connectedAt: new Date().toISOString(),
    lastUsedAt: null,
  };
  const changes: unknown[] = [];
  const page = await home(NONE, undefined, undefined, undefined, {
    channelOn: true,
    intercept(path, init) {
      if (path === "/api/evermatter/apps") return Promise.resolve(Response.json({ apps: [app] }));
      if (path === "/api/evermatter/cloud/home/levels")
        return Promise.resolve(Response.json(levels("initial", "light")));
      if (path === "/api/evermatter/apps/editor/context") {
        changes.push([init?.method, JSON.parse(String(init?.body))]);
        return Promise.resolve(Response.json({}, { status: changes.length === 1 ? 500 : 200 }));
      }
    },
  });
  const change = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Change how much Evermatter joins in for Editor"]'
  );
  assert.ok(change);
  await act(async () => change.click());
  const select = document.querySelector<HTMLSelectElement>(
    'select[aria-label="How much Evermatter joins in for Editor"]'
  );
  assert.ok(select);
  assert.ok(document.activeElement === select);
  assert.match(select.selectedOptions[0].text, /Light/);
  const pick = async () =>
    act(async () => {
      select.value = "coding";
      select.dispatchEvent(new page.dom.window.Event("change", { bubbles: true }));
    });
  await pick();
  assert.match(page.text(), /didn’t save/);
  assert.equal(select.value, "conversation");
  await pick();
  assert.equal(select.isConnected, false);
  assert.match(page.text(), /joins\s+in:\s+Balanced/);
  assert.deepEqual(changes, [
    ["POST", { context: "coding" }],
    ["POST", { context: "coding" }],
  ]);
});

function visibleAlert(pattern: RegExp) {
  return [...document.querySelectorAll('[role="alert"]')].some(
    (node) => !node.closest("[aria-hidden=true], [inert]") && pattern.test(node.textContent ?? "")
  );
}

it("monthly email allows another change after saving and ignores an older account read", async () => {
  const setting = { enabled: false, invited: true };
  const reread = Promise.withResolvers<Response>();
  const first = Promise.withResolvers<Response>();
  const changes: unknown[] = [];
  const page = await home(NONE, undefined, undefined, undefined, {
    intercept(path, init) {
      if (path === "/api/evermatter/account") {
        if (changes.length === 1) return reread.promise;
        if (changes.length === 2) return Promise.reject(new TypeError("offline"));
        return Promise.resolve(
          Response.json({ account: { ...OWNER, monthlyUpdateEmail: setting }, billing: BILLING })
        );
      }
      if (path === "/api/evermatter/account/monthly-update-email") {
        changes.push([init?.method, JSON.parse(String(init?.body))]);
        if (changes.length === 1) return first.promise;
        if (changes.length === 2)
          return Promise.resolve(
            Response.json({ success: true, monthlyUpdateEmail: { enabled: false, invited: false } })
          );
        return Promise.resolve(Response.json({ success: false }, { status: 500 }));
      }
    },
  });
  const turnOn = page.button("Turn on");
  assert.ok(turnOn);
  await act(async () => turnOn.click());
  assert.ok(turnOn.disabled);
  assert.ok(page.button("Not now")?.disabled);
  // A tool that reads the page's text also reads a collapsed line: no failure, no words.
  assert.doesNotMatch(document.body.textContent!, /did not save/);
  await act(async () => turnOn.click());
  assert.equal(changes.length, 1);
  const saved = { enabled: true, invited: false };
  await act(async () => first.resolve(Response.json({ success: true, monthlyUpdateEmail: saved })));
  assert.match(page.text(), /Monthly update email\s*On/);
  assert.equal(page.button("Turn off")?.disabled, false);
  assert.ok(!page.button("Not now"));
  await page.click("Turn off");
  assert.match(page.text(), /Monthly update email\s*Off/);
  await act(async () =>
    reread.resolve(
      Response.json({ account: { ...OWNER, monthlyUpdateEmail: saved }, billing: BILLING })
    )
  );
  assert.ok(!page.button("Not now"));
  assert.equal(page.button("Turn on")?.disabled, false);
  assert.equal(page.requests.filter((path) => path === "/api/evermatter/account").length, 3);
  assert.ok(!visibleAlert(/did not save/));
  await page.click("Turn on");
  assert.ok(visibleAlert(/did not save/));
  assert.equal(page.button("Turn on")?.disabled, false);
  assert.deepEqual(changes, [
    ["PUT", { enabled: true }],
    ["PUT", { enabled: false }],
    ["PUT", { enabled: true }],
  ]);
});

it("Not now keeps the invitation dismissed without opting in if the reread fails", async () => {
  const changes: unknown[] = [];
  const page = await home(NONE, undefined, undefined, undefined, {
    intercept(path, init) {
      if (path === "/api/evermatter/account") {
        if (changes.length) return Promise.reject(new Error("offline"));
        return Promise.resolve(
          Response.json({
            account: { ...OWNER, monthlyUpdateEmail: { enabled: false, invited: true } },
            billing: BILLING,
          })
        );
      }
      if (path === "/api/evermatter/account/monthly-update-email") {
        changes.push([init?.method, JSON.parse(String(init?.body))]);
        return Promise.resolve(
          Response.json({ success: true, monthlyUpdateEmail: { enabled: false, invited: false } })
        );
      }
    },
  });
  assert.ok(page.button("Not now"));
  await page.click("Not now");
  assert.deepEqual(changes, [["PUT", { dismissInvitation: true }]]);
  assert.ok(!page.button("Not now"));
  assert.equal(page.button("Turn on")?.disabled, false);
  assert.ok(!visibleAlert(/did not save/));
});

function planBillingButton(label: string) {
  const section = [...document.querySelectorAll("section")].find(
    (section) => section.querySelector("h2")?.textContent === "Plan and account"
  );
  const button = [...(section?.querySelectorAll("button") ?? [])].find(
    (button) => button.textContent === label
  );
  assert.ok(button);
  return button;
}

it("a portal failure after an account refresh stays visible when the banner goes away", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.now() });
  const portal = Promise.withResolvers<Response>();
  let recovered = false;
  const page = await home(NONE, undefined, undefined, undefined, {
    intercept(path) {
      if (!recovered && path === "/api/evermatter/account")
        return Promise.resolve(
          Response.json({ account: { ...OWNER, step: "connect-read-only" }, billing: BILLING })
        );
      if (path === "/api/evermatter/billing/portal") return portal.promise;
    },
  });
  await page.click("Fix billing");
  recovered = true;
  await act(async () => t.mock.timers.tick(31_000));
  await act(async () => document.dispatchEvent(new page.dom.window.Event("visibilitychange")));
  assert.ok(!page.button("Fix billing"));
  assert.equal(planBillingButton("Manage billing").getAttribute("aria-busy"), "true");
  await act(async () => portal.resolve(Response.json({}, { status: 503 })));
  assert.ok(visibleAlert(/Billing didn’t open/));
});

it("an account read from before a portal failure keeps the new error on screen", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.now() });
  const read = Promise.withResolvers<void>();
  let reading = false;
  const page = await home(NONE, undefined, undefined, undefined, {
    intercept(path) {
      if (path === "/api/evermatter/account")
        return reading
          ? read.promise.then(() => Response.json({ account: OWNER, billing: BILLING }))
          : Promise.resolve(
              Response.json({ account: { ...OWNER, step: "connect-read-only" }, billing: BILLING })
            );
      if (path === "/api/evermatter/billing/portal")
        return Promise.resolve(Response.json({}, { status: 503 }));
    },
  });
  reading = true;
  await act(async () => t.mock.timers.tick(31_000));
  await act(async () => document.dispatchEvent(new page.dom.window.Event("visibilitychange")));
  await act(async () => planBillingButton("Fix billing").click());
  assert.ok(visibleAlert(/Billing didn’t open/));
  await act(async () => read.resolve());
  assert.ok(planBillingButton("Manage billing"), "the older read has arrived");
  assert.ok(visibleAlert(/Billing didn’t open/));
});

it("a changed account clears a failed Fix billing attempt in Plan without a retry", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.now() });
  let recovered = false;
  const page = await home(NONE, undefined, undefined, undefined, {
    intercept(path) {
      if (!recovered && path === "/api/evermatter/account")
        return Promise.resolve(
          Response.json({ account: { ...OWNER, step: "connect-read-only" }, billing: BILLING })
        );
      if (path === "/api/evermatter/billing/portal")
        return Promise.resolve(Response.json({}, { status: 503 }));
    },
  });
  await act(async () => planBillingButton("Fix billing").click());
  assert.ok(visibleAlert(/Billing didn’t open/));
  recovered = true;
  await act(async () => t.mock.timers.tick(31_000));
  await act(async () => document.dispatchEvent(new page.dom.window.Event("visibilitychange")));
  assert.ok(planBillingButton("Manage billing"));
  assert.ok(!visibleAlert(/Billing didn’t open/), "the account has recovered");
});

for (const [step, label] of [
  ["connect-read-only", "Fix billing"],
  ["paused", "Resume subscription"],
]) {
  it(`${label} shares a busy portal, retries a failure and refreshes on return`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.now() });
    const pending = Promise.withResolvers<Response>();
    const opened = Promise.withResolvers<Response>();
    let recovered = false;
    const calls: string[] = [];
    const page = await home(NONE, undefined, undefined, undefined, {
      intercept(path, init) {
        if (!recovered && path === "/api/evermatter/account")
          return Promise.resolve(Response.json({ account: { ...OWNER, step }, billing: BILLING }));
        if (!recovered && step === "paused" && path === "/api/evermatter/status")
          return Promise.resolve(
            Response.json({ status: { state: "suspended", code: "EXOMEM_SUSPENDED" } })
          );
        if (path === "/api/evermatter/billing/portal") {
          calls.push(String(init?.method));
          // A fragment exercises location.assign without leaving the test document.
          return calls.length === 1 ? pending.promise : opened.promise;
        }
      },
    });
    const controls = [...document.querySelectorAll("button")].filter((button) =>
      [label, "Manage billing"].includes(button.textContent ?? "")
    );
    assert.equal(controls.length, 2);
    const action = label === "Fix billing" ? planBillingButton(label) : page.button(label);
    assert.ok(action);
    await act(async () => action.click());
    for (const button of controls) {
      assert.equal(button.getAttribute("aria-busy"), "true");
      await act(async () => button.click());
    }
    assert.deepEqual(calls, ["POST"]);
    await act(async () => pending.resolve(Response.json({}, { status: 503 })));
    assert.ok(visibleAlert(/Billing didn’t open/));
    const retry = label === "Fix billing" ? controls.find((button) => button !== action) : action;
    assert.ok(retry);
    await act(async () => retry.click());
    assert.deepEqual(calls, ["POST", "POST"]);
    assert.ok(!visibleAlert(/Billing didn’t open/), "the retry is in progress");
    await act(async () => opened.resolve(Response.json({ portalUrl: "#portal" })));
    assert.equal(window.location.hash, "#portal");
    assert.ok(!visibleAlert(/Billing didn’t open/));
    recovered = true;
    await act(async () => t.mock.timers.tick(31_000));
    await act(async () => document.dispatchEvent(new page.dom.window.Event("visibilitychange")));
    assert.match(document.querySelector("h1")!.textContent!, /memory is on/);
    assert.ok(!page.button(label));
    assert.ok(page.button("Manage billing"));
    assert.ok(!visibleAlert(/Billing didn’t open/));
  });
}
