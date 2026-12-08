import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode } from "react";

// A download link a signed-out person followed lands on sign-in with its path in `return`.
// The page admits it once and the flow carries it to the one place a sign-in finishes:
// followSignIn, mocked here so the test sees the target the flow hands it. The gate's own
// admission, fallback and side effects are covered in ../../_factors/__tests__/follow.test.ts,
// the redirect that writes `return` in lib/exomem-hosted's download test, and a refused
// code's refusal to follow in sign-in-return-refused.test.tsx. The admitted path also
// lives in this tab's storage, so a reload after the URL was stripped still carries it.
const followCalls: [string, string | null][] = [];

before(() => {
  for (const path of [
    "../journey.module.css",
    "../../_factors/factors.module.css",
    "../../../../components/exomem/phone.module.css",
    "../../../../components/exomem/Button.module.css",
    "../../../../components/exomem/TextField.module.css",
    "../../../../components/exomem/Notice.module.css",
    "../../../../components/exomem/SourceOffer.module.css",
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
      useTurnstile: () => ({
        mount: () => {},
        token: async () => "token",
        reset: () => {},
        start: async () => {},
        asking: false,
      }),
    },
  });
  mock.module("../../_factors/follow", {
    namedExports: {
      followSignIn: (destination: string, returnTo: string | null = null) => {
        followCalls.push([destination, returnTo]);
        return true;
      },
    },
  });
});
after(() => mock.reset());

/** Signs in through the emailed code, with `returnTo` as the page admitted it. */
async function signInWithReturn(returnTo: string | null, storedReturn: string | null = null) {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/sign-in",
    pretendToBeVisual: true,
  });
  // The tab had carried the return before a reload brought the page back without it.
  if (storedReturn) dom.window.sessionStorage.setItem("evermatter-sign-in-return", storedReturn);
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string) => {
      if (String(url).endsWith("/api/evermatter/access/start"))
        return new Response(
          JSON.stringify({
            success: true,
            status: "if_eligible_email_sent",
            retryAfterSeconds: 0,
          }),
          { status: 202 }
        );
      if (String(url).endsWith("/api/evermatter/access/session"))
        return new Response(JSON.stringify({ authenticated: false }), { status: 200 });
      if (String(url).endsWith("/api/evermatter/access/magic-link/code"))
        return new Response(JSON.stringify({ destination: "/exomem/home" }), { status: 200 });
      return new Response("{}", { status: 404 });
    },
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  // React DOM reads the browser it runs in when it loads, so it loads after the globals.
  const { createRoot } = await import("react-dom/client");
  const { default: SignInClient } = await import("../../sign-in/sign-in-client");
  const root = createRoot(document.getElementById("mount")!);
  await act(async () =>
    root.render(
      createElement(SignInClient, {
        existingSessionDestination: null,
        returnTo,
        reviewerEnabled: false,
        statusPageUrl: "https://status.example.test/",
        passkeys: { signIn: false, here: false },
      })
    )
  );
  const input = document.querySelector<HTMLInputElement>('input[name="email"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "person@example.com"
    );
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await act(async () => {
    document.querySelector("form")!.requestSubmit();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const code = document.querySelector<HTMLInputElement>('input[name="code"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
      code,
      "418290"
    );
    code.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await new Promise((resolve) => setImmediate(resolve));
  });
  await act(async () => new Promise((resolve) => setImmediate(resolve)));
  return {
    calls: () => followCalls.slice(),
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

it("returns to the download the person tapped, past the server's own destination", async () => {
  followCalls.length = 0;
  const download = "/api/evermatter/cloud/download?path=Notes%2Fa.md";
  const run = await signInWithReturn(download);
  try {
    assert.deepEqual(run.calls(), [["/exomem/home", download]]);
  } finally {
    await run.close();
  }
});

it("follows the server's destination when the page carried no return", async () => {
  followCalls.length = 0;
  const run = await signInWithReturn(null);
  try {
    assert.deepEqual(run.calls(), [["/exomem/home", null]]);
  } finally {
    await run.close();
  }
});

it("carries the return through a reload after `return` left the address bar", async () => {
  followCalls.length = 0;
  const download = "/api/evermatter/cloud/download?path=Notes%2Fa.md";
  const run = await signInWithReturn(null, download);
  try {
    assert.deepEqual(run.calls(), [["/exomem/home", download]]);
  } finally {
    await run.close();
  }
});
