import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { HomePage } from "../home-frame";

before(() => {
  mock.module("../home-frame.module.css", { defaultExport: {} });
});
after(() => mock.reset());

for (const [address, focused] of [
  ["#your-data", "Your data"],
  ["", "Settings"],
  // A part that is not on the page yet, or shows nothing yet.
  ["#tenant-lock", "Settings"],
  ["#connected-services", "Settings"],
] as const) {
  it(`from Overview to Settings${address}, the focus goes to "${focused}"`, async () => {
    const { window } = new JSDOM('<!doctype html><div id="mount"></div>', {
      url: "http://localhost/exomem/home",
    });
    Object.assign(window, { scrollTo: () => {} });
    const originals = new Map<string, PropertyDescriptor | undefined>();
    for (const [key, value] of Object.entries({
      window,
      document: window.document,
      IS_REACT_ACT_ENVIRONMENT: true,
    })) {
      originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    const { createRoot } = await import("react-dom/client");
    const { HomeMove } = await import("../home-move");
    const root = createRoot(window.document.getElementById("mount")!);
    try {
      const show = (page: HomePage, parts: React.ReactNode) =>
        act(async () => root.render(<HomeMove page={page}>{parts}</HomeMove>));
      await show("overview", <h1 key="overview">Home</h1>);
      window.history.replaceState(null, "", `/exomem/home/settings${address}`);
      await show(
        "settings",
        <div key="settings">
          <h1>Settings</h1>
          <section id="your-data">
            <h2>Your data</h2>
          </section>
          <section id="connected-services" hidden>
            <h2>Connected services</h2>
          </section>
        </div>
      );
      assert.equal(window.document.activeElement?.textContent, focused);
    } finally {
      await act(async () => root.unmount());
      window.close();
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
}
