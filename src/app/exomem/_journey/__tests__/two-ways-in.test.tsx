import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, useState } from "react";
import { passkeySignInCopy } from "../../_factors/copy";
import { failureCopy } from "../copy";

// The sign-in form with both ways in. This runner loads no CSS and runs no passkey, so stylesheets
// and the ceremony are stood in for, and so are the drawings and Cloudflare's widget.
const SRC = new URL("../../../../", import.meta.url);
before(() => {
  for (const folder of ["app/exomem/", "components/exomem/"])
    for (const file of readdirSync(new URL(folder, SRC), { recursive: true }) as string[])
      if (file.endsWith(".module.css"))
        mock.module(new URL(folder + file, SRC).href, { defaultExport: {} });
  for (const name of ["FlowField", "PairedTiles", "Wordmark", "ThemeToggle", "Mark"])
    mock.module(`../../../../components/exomem/${name}`, { namedExports: { [name]: () => null } });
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
  mock.module("../../_factors/passkey-sign-in", {
    namedExports: {
      usePasskeySignIn: () => {
        const [message, setMessage] = useState<string | null>(null);
        return {
          offered: true,
          working: false,
          message,
          clearMessage: () => setMessage(null),
          signInWithButton: async () => setMessage(passkeySignInCopy.refused),
        };
      },
    },
  });
});
after(() => mock.reset());

// Catches a passkey that fails without a word because the bot check failed before it.
it("says what stopped the last way in, not an earlier one", async () => {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/sign-in",
    pretendToBeVisual: true,
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async () => new Response(JSON.stringify({ error: "challenge_failed" }), { status: 400 }),
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { StartFlow } = await import("../start-flow");
  const root = createRoot(document.getElementById("mount")!);
  const run = (action: () => void) =>
    act(async () => {
      action();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const said = () =>
    [failureCopy.challenge, passkeySignInCopy.refused].filter((words) =>
      document.querySelector("main")!.textContent!.includes(words)
    );
  const askForEmail = () => run(() => document.querySelector("form")!.requestSubmit());
  try {
    await act(async () =>
      root.render(
        createElement(StartFlow, {
          context: { kind: "web" },
          reviewerEnabled: false,
          statusPageUrl: "https://status.example.test/",
          frame: {},
          passkeys: { signIn: true, here: true },
        })
      )
    );
    await run(() => {
      const input = document.querySelector<HTMLInputElement>('input[name="email"]')!;
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "person@example.com"
      );
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await askForEmail();
    assert.deepEqual(said(), [failureCopy.challenge]);
    await run(() =>
      [...document.querySelectorAll("button")]
        .find((button) => button.textContent === passkeySignInCopy.button)!
        .click()
    );
    assert.deepEqual(said(), [passkeySignInCopy.refused]);
    await askForEmail();
    assert.deepEqual(said(), [failureCopy.challenge]);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
