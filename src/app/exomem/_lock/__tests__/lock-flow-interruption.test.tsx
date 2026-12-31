import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import type { LockStatus } from "../lock-api";

const status: LockStatus = {
  cellId: "abcdefghijklmn23",
  tenantId: "44444444-4444-4444-8444-444444444444",
  ceremonyKeyRegistered: true,
  enabled: false,
  enabledAt: null,
  rootKeyVersion: 1,
  savedCodeConfirmed: false,
  totpRequired: false,
  totpLocked: false,
  nextCodeKeyVersion: 2,
  activeCodeKeys: [],
  passwordPausedUntil: null,
  passwordFloorGuesses: 10_000_000_000,
  sessionId: "55555555-5555-4555-8555-555555555555",
  serverNow: new Date().toISOString(),
  readAt: Date.now(),
  waitHours: 168,
  wait: null,
  wraps: [
    {
      wrapId: "00000000-0000-4000-8000-000000000001",
      method: "recovery_code",
      createdAt: "2026-12-12T12:00:00.000Z",
    },
  ],
};

before(() => {
  for (const path of [
    "../lock.module.css",
    "../../../../components/exomem/phone.module.css",
    "../../../../components/exomem/Button.module.css",
    "../../../../components/exomem/Modal.module.css",
    "../../../../components/exomem/TextField.module.css",
    "../../../../components/exomem/Transitions.module.css",
  ])
    mock.module(path, { defaultExport: {} });
  mock.module("../../home/home-chrome.tsx", {
    namedExports: {
      Section: ({ title, children }: { title: string; children?: ReactNode }) =>
        createElement("section", null, createElement("h2", null, title), children),
    },
  });
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
  // The factor dialogs import the whole factor API and its styles; this test never opens one.
  mock.module("../../_factors/factor-flow.tsx", { namedExports: { ProofDialog: () => null } });
});
after(() => mock.reset());

it("warns that an interrupted setup is replaced before starting fresh", async () => {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', { url: "http://localhost/" });
  Object.assign(dom.window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
    close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    requestAnimationFrame: () => 1,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  try {
    const { createRoot } = await import("react-dom/client");
    const { SetupDialog } = await import("../lock-flow");
    const root: Root = createRoot(dom.window.document.getElementById("mount")!);
    await act(async () =>
      root.render(
        createElement(SetupDialog, {
          status,
          email: "owner@example.com",
          onDone: () => Promise.resolve(null),
          onClose: () => undefined,
        })
      )
    );
    const text = () => dom.window.document.body.textContent ?? "";
    assert.ok(
      text().includes(
        "The earlier unfinished setup will be replaced, and its recovery code will no longer work."
      )
    );
    const start = [...dom.window.document.querySelectorAll("button")].find(
      (button) => button.textContent === "Start fresh setup"
    );
    assert.ok(start);
    await act(async () => start.click());
    assert.ok(text().includes("Before you lock your vault"));
    await act(async () => root.unmount());
  } finally {
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
