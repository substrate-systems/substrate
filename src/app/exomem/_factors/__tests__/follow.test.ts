import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EXOMEM_SIGN_IN_EVENT_KEY,
  LEGACY_SIGN_IN_EVENT_KEY,
} from "@/lib/exomem-hosted/hosted-browser";
import { followSignIn, signInFollowTarget } from "../follow";

// The follow after a sign-in: the server's destination keeps its own check, and only a
// followable one lets the download return the page carried replace it. A failed sign-in
// has no followable destination, so a return can never turn a refusal into a navigation.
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
  it("prefers an admitted download return to a followable destination", () => {
    assert.equal(signInFollowTarget("/exomem/home", DOWNLOAD), DOWNLOAD);
  });

  it("falls back to the destination when the return is not admitted", () => {
    assert.equal(signInFollowTarget("/exomem/home", "/exomem/setup"), "/exomem/home");
  });

  it("replaces only a followable destination: a failed sign-in's is not", () => {
    assert.equal(signInFollowTarget("", DOWNLOAD), null);
    assert.equal(signInFollowTarget("/api/evermatter/access/session", DOWNLOAD), null);
    assert.equal(signInFollowTarget("javascript:alert(1)", DOWNLOAD), null);
  });

  it("keeps the server's own rules for its destination", () => {
    assert.equal(signInFollowTarget("/exomem/home", null), "/exomem/home");
    // An absolute https destination stays followable, as the app's own redirects are.
    assert.equal(
      signInFollowTarget("https://app.example/callback", null),
      "https://app.example/callback"
    );
    assert.equal(signInFollowTarget("", null), null);
  });
});

describe("followSignIn", () => {
  it("sends the signed-in browser back to the download it came from", () => {
    const { win, navigated, restore } = fakeWindow();
    try {
      win.sessionStorage.setItem(
        "evermatter-code-step",
        JSON.stringify({ email: "p@x.test", sentAt: 1, retryAt: 2, formNonce: null, tries: 0 })
      );
      win.localStorage.setItem(LEGACY_SIGN_IN_EVENT_KEY, "earlier");
      assert.equal(followSignIn("/exomem/home", DOWNLOAD), true);
      assert.deepEqual(navigated, [DOWNLOAD]);
      assert.ok(win.localStorage.getItem(EXOMEM_SIGN_IN_EVENT_KEY), "other tabs are woken");
      assert.equal(win.localStorage.getItem(LEGACY_SIGN_IN_EVENT_KEY), null);
      assert.equal(win.sessionStorage.getItem("evermatter-code-step"), null);
      assert.equal(win.sessionStorage.getItem("evermatter-code-refused-sends"), null);
    } finally {
      restore();
    }
  });

  it("re-admits the return itself and falls back to the server's destination", () => {
    const { navigated, restore } = fakeWindow();
    try {
      assert.equal(
        followSignIn("/exomem/home", "https://evil.example/api/evermatter/cloud/download?path=a"),
        true
      );
      assert.deepEqual(navigated, ["/exomem/home"]);
    } finally {
      restore();
    }
  });

  it("goes nowhere on a failed sign-in, even with a return to follow", () => {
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
      assert.equal(followSignIn("", DOWNLOAD), false);
      assert.deepEqual(navigated, []);
      assert.equal(win.localStorage.getItem(EXOMEM_SIGN_IN_EVENT_KEY), null);
      assert.equal(win.sessionStorage.getItem("evermatter-code-step"), step);
    } finally {
      restore();
    }
  });
});
