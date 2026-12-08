import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EXOMEM_SIGN_IN_EVENT_KEY,
  LEGACY_SIGN_IN_EVENT_KEY,
} from "@/lib/exomem-hosted/hosted-browser";
import { followSignIn, signInFollowTarget } from "../follow";

// The follow after a sign-in: the server computes the destination — the default, a
// flow's own, or the download a signed-out person came from — and the page admits
// exactly those shapes again, so a crafted answer can never send the browser anywhere.
const DOWNLOAD = "/api/evermatter/cloud/download?path=Notes%2Fa.md";

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

function fakeWindow() {
  const navigated: string[] = [];
  const win = {
    localStorage: fakeStorage(),
    sessionStorage: fakeStorage(),
    location: { replace: (url: string) => void navigated.push(url) },
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: win });
  return {
    win,
    navigated,
    restore() {
      if (original) Object.defineProperty(globalThis, "window", original);
      else Reflect.deleteProperty(globalThis, "window");
    },
  };
}

describe("signInFollowTarget", () => {
  it("follows the download the server returns for a carried return", () => {
    assert.equal(signInFollowTarget(DOWNLOAD), DOWNLOAD);
  });

  it("follows the server's own destinations, and only their shapes", () => {
    assert.equal(signInFollowTarget("/exomem/home"), "/exomem/home");
    // An absolute https destination stays followable, as the app's own redirects are.
    assert.equal(
      signInFollowTarget("https://app.example/callback"),
      "https://app.example/callback"
    );
  });

  it("refuses every other shape, and rebuilds a noisy download without its ticket", () => {
    assert.equal(signInFollowTarget(""), null);
    assert.equal(signInFollowTarget("/api/evermatter/access/session"), null);
    assert.equal(signInFollowTarget("javascript:alert(1)"), null);
    assert.equal(signInFollowTarget("//evil.example/api/evermatter/cloud/download?path=a"), null);
    // A download shape with noise is rebuilt, never followed as-is: the ticket cannot survive.
    assert.equal(
      signInFollowTarget("/api/evermatter/cloud/download?path=a&ticket=bearer"),
      "/api/evermatter/cloud/download?path=a"
    );
  });
});

describe("followSignIn", () => {
  it("sends the signed-in browser where the server sent it and wakes the other tabs", () => {
    const { win, navigated, restore } = fakeWindow();
    try {
      win.sessionStorage.setItem(
        "evermatter-code-step",
        JSON.stringify({ email: "p@x.test", sentAt: 1, retryAt: 2, formNonce: null, tries: 0 })
      );
      win.localStorage.setItem(LEGACY_SIGN_IN_EVENT_KEY, "earlier");
      assert.equal(followSignIn(DOWNLOAD), true);
      assert.deepEqual(navigated, [DOWNLOAD]);
      assert.ok(win.localStorage.getItem(EXOMEM_SIGN_IN_EVENT_KEY), "other tabs are woken");
      assert.equal(win.localStorage.getItem(LEGACY_SIGN_IN_EVENT_KEY), null);
      assert.equal(win.sessionStorage.getItem("evermatter-code-step"), null);
      assert.equal(win.sessionStorage.getItem("evermatter-code-refused-sends"), null);
    } finally {
      restore();
    }
  });

  it("goes nowhere on a failed sign-in", () => {
    const { win, navigated, restore } = fakeWindow();
    try {
      const step = JSON.stringify({
        email: "p@x.test",
        sentAt: 1,
        retryAt: 2,
        formNonce: null,
        tries: 0,
      });
      win.sessionStorage.setItem("evermatter-code-step", step);
      assert.equal(followSignIn(""), false);
      assert.deepEqual(navigated, []);
      assert.equal(win.localStorage.getItem(EXOMEM_SIGN_IN_EVENT_KEY), null);
      assert.equal(win.sessionStorage.getItem("evermatter-code-step"), step);
    } finally {
      restore();
    }
  });
});
