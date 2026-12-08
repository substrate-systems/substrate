import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { JSDOM, VirtualConsole } from "jsdom";
import { act, createElement, type ReactNode } from "react";
import { EXOMEM_SIGN_IN_EVENT_KEY } from "@/lib/exomem-hosted/hosted-browser";
import { codeCopy } from "../copy";

// A refused code must end where a refused code always ended: the wrong-code line, the
// code step kept, no sign-in event, no navigation — the return the page carries is for a
// finished sign-in only. followSignIn runs for real here: a mock that always answers true
// would hide exactly this.
before(() => {
  for (const path of [
    "../journey.module.css",
    "../../../../components/exomem/phone.module.css",
    "../../../../components/exomem/Button.module.css",
    "../../../../components/exomem/Notice.module.css",
    "../../../../components/exomem/Transitions.module.css",
    "../../../../components/exomem/SegmentedSwitch.module.css",
    "../../../../components/exomem/CodeSlots.module.css",
  ])
    mock.module(path, { defaultExport: {} });
  mock.module("../../../../components/exomem/Mark", { namedExports: { Mark: () => null } });
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
});
after(() => mock.reset());

it("a refused code keeps its refusal: the carried return is never followed", async () => {
  const virtualConsole = new VirtualConsole();
  const jsdomErrors: Error[] = [];
  virtualConsole.on("jsdomError", (error) => jsdomErrors.push(error));
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/sign-in?return=%2Fapi%2Fevermatter%2Fcloud%2Fdownload%3Fpath%3Da",
    pretendToBeVisual: true,
    virtualConsole,
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    // The one answer a wrong code draws: refused, and no destination a follow could use.
    fetch: async (url: string) =>
      String(url).endsWith("/api/evermatter/access/magic-link/code")
        ? new Response(JSON.stringify({ status: "code_refused" }), { status: 401 })
        : new Response("{}", { status: 404 }),
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  try {
    const { createRoot } = await import("react-dom/client");
    const { SignInCode } = await import("../sign-in-code-form");
    const root = createRoot(document.getElementById("mount")!);
    const download = "/api/evermatter/cloud/download?path=Notes%2Fa.md";
    await act(async () =>
      root.render(
        createElement(SignInCode, {
          sentAt: null,
          returnTo: download,
          onSecondStep: () => {},
        })
      )
    );
    const input = document.querySelector<HTMLInputElement>('input[name="code"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "418290"
      );
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await new Promise((resolve) => setImmediate(resolve));
    });
    await act(async () => new Promise((resolve) => setImmediate(resolve)));

    assert.ok(document.body.textContent?.includes(codeCopy.wrong), "the wrong-code line shows");
    assert.equal(
      dom.window.localStorage.getItem(EXOMEM_SIGN_IN_EVENT_KEY),
      null,
      "no sign-in event woke the other tabs"
    );
    assert.deepEqual(
      jsdomErrors.map((error) => String(error.message ?? error)),
      [],
      "no navigation was attempted"
    );
    await act(async () => root.unmount());
  } finally {
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
