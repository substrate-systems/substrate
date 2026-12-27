import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { resetStepCopy, secondStepCopy } from "../copy";

// The second step's reset, drawn for real over a stubbed server. This runner loads no CSS, so
// stylesheets are stood in for, and so are the drawings.
const SRC = new URL("../../../../", import.meta.url);
before(() => {
  for (const folder of ["app/exomem/", "components/exomem/"])
    for (const file of readdirSync(new URL(folder, SRC), { recursive: true }) as string[])
      if (file.endsWith(".module.css"))
        mock.module(new URL(folder + file, SRC).href, { defaultExport: {} });
  for (const name of ["FlowField", "PairedTiles", "Wordmark", "ThemeToggle", "Mark"])
    mock.module(`../../../../components/exomem/${name}`, { namedExports: { [name]: () => null } });
});
after(() => mock.reset());

// Catches a double click on "Lost everything?" that finishes the reset, which clears every way to
// sign in, before its warning could be read: the two buttons can stand at the same height.
it("finishes a reset only for a press that comes after its warning", async () => {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/sign-in",
    pretendToBeVisual: true,
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const writes: string[] = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push(String(url));
      return String(url).endsWith("/api/evermatter/access/second-step")
        ? new Response(
            JSON.stringify({
              success: true,
              secondStep: {
                passkey: false,
                authenticatorApp: "active",
                recoveryCode: true,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                reset: { kind: "due" },
              },
            })
          )
        : new Response("{}", { status: 503 });
    },
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { SecondStep } = await import("../second-step");
  const root = createRoot(document.getElementById("mount")!);
  const settle = (ms = 0) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
  const press = async (label: string) => {
    await act(async () => {
      [...document.querySelectorAll("button")]
        .find((button) => button.textContent === label)!
        .click();
    });
  };
  try {
    await act(async () =>
      root.render(createElement(SecondStep, { passkeysHere: false, onRestart: () => {} }))
    );
    await settle(10);
    await press(secondStepCopy.lost);
    await press(resetStepCopy.lost);
    assert.ok(document.body.textContent!.includes(resetStepCopy.dueWarn));
    await press(resetStepCopy.finish);
    await press(resetStepCopy.back);
    await settle(10);
    assert.deepEqual(writes, []);
    assert.ok(document.body.textContent!.includes(resetStepCopy.dueWarn), "the warning stays");
    await settle(550);
    await press(resetStepCopy.finish);
    await settle(10);
    assert.equal(writes.length, 1);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
