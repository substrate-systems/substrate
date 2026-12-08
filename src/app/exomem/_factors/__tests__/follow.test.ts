import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EXOMEM_SIGN_IN_EVENT_KEY,
  LEGACY_SIGN_IN_EVENT_KEY,
} from "@/lib/exomem-hosted/hosted-browser";
import { followSignIn, signInFollowTarget } from "../follow";

// The follow after a sign-in: a return the page carried — admitted again here, whatever
// the caller passed — wins over the server's own destination, which keeps its own check.
const ORIGIN = "https://app.example.test";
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
    location: {
      origin: ORIGIN,
      replace: (url: string) => void navigated.push(url),
    },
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
  it("prefers an admitted download return to the server's destination", () => {
    assert.equal(signInFollowTarget("/exomem/home", DOWNLOAD, ORIGIN), DOWNLOAD);
  });

  it("falls back to the server's destination when the return is not the download route", () => {
    assert.equal(signInFollowTarget("/exomem/home", "/exomem/setup", ORIGIN), "/exomem/home");
    assert.equal(
      signInFollowTarget(
        "/exomem/home",
        "//evil.example/api/evermatter/cloud/download?path=a",
        ORIGIN
      ),
      "/exomem/home"
    );
    assert.equal(
      signInFollowTarget(
        "/exomem/home",
        "https://evil.example/api/evermatter/cloud/download?path=a",
        ORIGIN
      ),
      "/exomem/home"
    );
  });

  it("keeps the server's own rules for its destination, and refuses when nothing follows", () => {
    assert.equal(signInFollowTarget("/exomem/home", null, ORIGIN), "/exomem/home");
    // An absolute https destination stays followable, as the app's own redirects are.
    assert.equal(
      signInFollowTarget("https://app.example/callback", null, ORIGIN),
      "https://app.example/callback"
    );
    assert.equal(signInFollowTarget("/api/evermatter/access/session", null, ORIGIN), null);
    assert.equal(signInFollowTarget("javascript:alert(1)", null, ORIGIN), null);
    assert.equal(signInFollowTarget("", null, ORIGIN), null);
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

  it("follows nothing when neither input is followable", () => {
    const { navigated, restore } = fakeWindow();
    try {
      assert.equal(followSignIn("/api/evermatter/access/session", "https://evil.example/x"), false);
      assert.deepEqual(navigated, []);
    } finally {
      restore();
    }
  });
});
