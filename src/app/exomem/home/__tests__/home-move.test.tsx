import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { HomePage } from "../home-frame";

before(() => {
  mock.module("../home-frame.module.css", { defaultExport: {} });
});
after(() => mock.reset());

type Show = (page: HomePage, path: string, parts: React.ReactNode) => Promise<void>;

/** Draws Home's pages in a browser of its own, which stands at `address`. */
async function onStage(
  address: string,
  run: (show: Show, window: JSDOM["window"]) => Promise<void>
) {
  const { window } = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: `http://localhost${address}`,
    pretendToBeVisual: true,
  });
  Object.assign(window, { scrollTo: () => {} });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window,
    document: window.document,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { HomeMove } = await import("../home-move");
  const root = createRoot(window.document.getElementById("mount")!);
  try {
    await run(
      (page, path, parts) =>
        act(async () =>
          root.render(
            <HomeMove page={page} path={path}>
              {parts}
            </HomeMove>
          )
        ),
      window
    );
  } finally {
    await act(async () => root.unmount());
    window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

for (const [address, focused] of [
  ["#your-data", "Your data"],
  ["", "Settings"],
  // A part that is not on the page yet, or shows nothing yet.
  ["#tenant-lock", "Settings"],
  ["#connected-services", "Settings"],
] as const) {
  it(`from Overview to Settings${address}, the focus goes to "${focused}"`, async () => {
    await onStage("/exomem/home", async (show, window) => {
      await show("overview", "/exomem/home", <h1 key="overview">Home</h1>);
      window.history.replaceState(null, "", `/exomem/home/settings${address}`);
      await show(
        "settings",
        "/exomem/home/settings",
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
    });
  });
}

it("a link pressed before Back has shown its page still moves the focus to the title", async () => {
  await onStage("/exomem/home/library/people", async (show, window) => {
    const part = (title: string) => (
      <div key={title}>
        <h1>{title}</h1>
        <a href="#all">All</a>
      </div>
    );
    await show("library", "/exomem/home/library/people", part("People"));
    window.history.replaceState(null, "", "/exomem/home/library/places");
    window.dispatchEvent(new window.PopStateEvent("popstate"));
    window.document.querySelector("a")!.click();
    window.history.replaceState(null, "", "/exomem/home/library");
    await show("library", "/exomem/home/library", part("Library"));
    await new Promise((done) => window.requestAnimationFrame(done));
    assert.equal(window.document.activeElement?.textContent, "Library");
  });
});

it("the focus waits for a title that a part of Library draws some frames later", async () => {
  await onStage("/exomem/home/library/people", async (show, window) => {
    const frame = () => new Promise((done) => window.requestAnimationFrame(done));
    const go = async (path: string) => {
      window.history.replaceState(null, "", path);
      await show("library", path, <button key={path}>Find</button>);
      await frame();
      await frame();
    };
    const drawn = async (path: string) => {
      await show(
        "library",
        path,
        <div key="drawn">
          <h1>Entities</h1>
          <button>Find</button>
        </div>
      );
      await frame();
      await frame();
    };
    await show("library", "/exomem/home/library/people", <h1 key="people">People</h1>);
    await go("/exomem/home/library/entities");
    await drawn("/exomem/home/library/entities");
    assert.equal(window.document.activeElement?.textContent, "Entities");

    const press = (key: string, held = {}) =>
      window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key, ...held }));
    await go("/exomem/home/library/sources");
    press("Control", { ctrlKey: true });
    // What a browser sends when it fills in a field: no key, and nobody pressed anything.
    const errors: string[] = [];
    window.addEventListener("error", (event) => errors.push(event.message));
    window.document.dispatchEvent(new window.Event("keydown"));
    assert.deepEqual(errors, []);
    await drawn("/exomem/home/library/sources");
    assert.equal(window.document.activeElement?.textContent, "Entities", "a modifier alone");

    // A press or a key in between is where the person goes on; the title does not take the focus back.
    for (const [part, goOn] of [
      ["files", () => window.document.querySelector("button")!.click()],
      ["topics", () => press("Tab")],
      ["people", () => window.dispatchEvent(new window.PopStateEvent("popstate"))],
    ] as const) {
      await go(`/exomem/home/library/${part}`);
      goOn();
      await drawn(`/exomem/home/library/${part}`);
      assert.equal(window.document.activeElement, window.document.body, part);
    }
  });
});
