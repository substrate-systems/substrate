import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { JSDOM, VirtualConsole } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { AccountView } from "./AccountView";

const snapshot = {
  email: "person@example.com",
  subscriptionStatus: "active" as const,
  plan: null,
  currentPeriodEnd: null,
  scheduledCancelAt: null,
  gracePeriodEndsAt: null,
  retentionEndsAt: null,
  hasPaddleCustomer: false,
};
const originalFetch = globalThis.fetch;
let dom: JSDOM | undefined;
let root: Root | undefined;

/** Signs out with `answer` as the server's; returns what the page says and whether it tried to leave. */
async function signOut(answer: () => Promise<Response>) {
  let left = false;
  const virtualConsole = new VirtualConsole();
  // jsdom reports a navigation instead of making it.
  virtualConsole.on("jsdomError", (error) => {
    left ||= /navigation/i.test(error.message);
  });
  dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "https://example.com/account",
    virtualConsole,
  });
  const { window } = dom;
  for (const [key, value] of Object.entries({
    window,
    self: window, // next/link asks it for an idle moment
    document: window.document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    Object.defineProperty(globalThis, key, { configurable: true, value, writable: true });
  }
  globalThis.fetch = answer;
  const mount = window.document.getElementById("mount");
  assert.ok(mount);
  root = createRoot(mount);
  await act(async () => root?.render(<AccountView snapshot={snapshot} />));
  const button = [...window.document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Sign out"
  );
  assert.ok(button);
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  assert.equal(button.disabled, false);
  return { left, said: window.document.querySelector('[role="alert"]')?.textContent ?? "" };
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  dom?.window.close();
  dom = undefined;
  globalThis.fetch = originalFetch;
});

describe("signing out of the account page", () => {
  it("says that the person is still signed in when the server refuses", async () => {
    const { left, said } = await signOut(async () => new Response(null, { status: 500 }));
    assert.equal(left, false);
    assert.match(said, /You are still signed in/);
  });

  it("says that the person may still be signed in when no answer comes", async () => {
    const { left, said } = await signOut(async () => {
      throw new TypeError("fetch failed");
    });
    assert.equal(left, false);
    assert.match(said, /may still be signed in/);
  });

  for (const status of [204, 401]) {
    it(`leaves the page when the session has ended (${status})`, async () => {
      const { left, said } = await signOut(async () => new Response(null, { status }));
      assert.equal(left, true);
      assert.equal(said, "");
    });
  }
});
