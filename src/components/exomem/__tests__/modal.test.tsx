import assert from "node:assert/strict";
import { after, afterEach, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, useState } from "react";
import type { Root } from "react-dom/client";

before(() => {
  for (const name of ["Modal", "Transitions"])
    mock.module(`../${name}.module.css`, { defaultExport: {} });
});
after(() => mock.reset());

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

/** A page of Home with one pane, on a phone, where the pane is a sheet that a finger can pull. */
async function pane({ holds = false, removes = false, focuses = true, leads = false } = {}) {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/home",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  let invoker: Element | null = null;
  Object.assign(window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      invoker = window.document.activeElement;
      this.setAttribute("open", "");
      this.querySelector("button")?.focus();
    },
    close(this: HTMLDialogElement) {
      this.removeAttribute("open");
      (invoker as HTMLElement | null)?.focus();
    },
  });
  window.HTMLElement.prototype.setPointerCapture = () => {};
  const originals = new Map<string, PropertyDescriptor | undefined>();
  Object.assign(window, { matchMedia: () => ({ matches: true }) });
  for (const [key, value] of Object.entries({
    window,
    document: window.document,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { Modal } = await import("../Modal");
  function Page() {
    const [open, setOpen] = useState(false);
    const [there, setThere] = useState(true);
    const [codeShows, showCode] = useState(holds);
    const [step, setStep] = useState(1);
    return (
      <main>
        <h1>Settings</h1>
        {there && <button onClick={() => setOpen(true)}>Open</button>}
        {open && (
          <Modal
            key={step}
            open
            onClose={() => {
              setOpen(false);
              if (removes) setThere(false);
            }}
            title="Pane"
            placement="side"
            holds={codeShows}
          >
            <button
              onClick={() => {
                if (!leads) return showCode(true);
                setStep(2);
                setThere(false);
              }}
            >
              Inside
            </button>
          </Modal>
        )}
      </main>
    );
  }
  const root: Root = createRoot(window.document.getElementById("mount")!);
  await act(async () => root.render(<Page />));
  cleanup = async () => {
    await act(async () => root.unmount());
    window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  const opener = window.document.querySelector("button")!;
  if (focuses) opener.focus();
  await act(async () => opener.click());
  const dialog = () => window.document.querySelector("dialog");
  const send = (target: Element, type: string, clientY: number) =>
    act(async () => {
      const event = new window.MouseEvent(type, { bubbles: true, clientX: 5, clientY });
      target.dispatchEvent(event);
    });
  return {
    dialog,
    showCode: () => act(async () => dialog()!.querySelector("button")!.click()),
    nextPane: () => act(async () => dialog()!.querySelector("button")!.click()),
    focused: () => window.document.activeElement?.textContent,
    frame: () =>
      act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))),
    close: () =>
      act(async () => dialog()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click()),
    async tapOutside(meanwhile?: () => Promise<void>) {
      await send(dialog()!, "pointerdown", 900);
      await meanwhile?.();
      await send(dialog()!, "click", 900);
    },
    async pullDown(meanwhile?: () => Promise<void>) {
      const header = dialog()!.querySelector("h2")!.parentElement!.parentElement!;
      await send(header, "pointerdown", 10);
      await send(header, "pointermove", 400);
      await meanwhile?.();
      await send(header, "pointerup", 400);
    },
    async escape() {
      await act(async () => dialog()!.dispatchEvent(new window.Event("cancel")));
    },
  };
}

it("the focus goes back to the control that opened the pane", async () => {
  const page = await pane();
  await page.close();
  await page.frame();
  assert.equal(page.focused(), "Open");
});

it("the focus stays where it is in a browser that gives a pressed button none", async () => {
  const page = await pane({ focuses: false });
  await page.close();
  await page.frame();
  assert.equal(document.activeElement?.tagName, "BODY");
});

it("the focus goes to the page's title when the control that opened the pane is gone", async () => {
  const page = await pane({ removes: true });
  await page.close();
  await page.frame();
  assert.equal(page.focused(), "Settings");
  assert.equal(document.activeElement?.tagName, "H1", "not the body, which holds the same text");
});

it("the focus goes to the page's title after a second pane, when the first one's control is gone", async () => {
  const page = await pane({ leads: true });
  await page.nextPane();
  await page.frame();
  await page.close();
  await page.frame();
  assert.equal(document.activeElement?.tagName, "H1");
});

for (const way of ["tapOutside", "pullDown"] as const) {
  it(`${way} closes a pane, but not one that holds a code`, async () => {
    const plain = await pane();
    await plain[way]();
    assert.ok(!plain.dialog());
    await cleanup!();
    const held = await pane({ holds: true });
    await held[way]();
    assert.ok(held.dialog()?.open);
  });

  it(`${way} does not close a step with a code that comes before the finger lifts`, async () => {
    const page = await pane();
    await page[way](page.showCode);
    assert.ok(page.dialog()?.open);
  });
}

for (const way of ["close", "escape"] as const) {
  it(`${way} closes a pane that holds a code`, async () => {
    const page = await pane({ holds: true });
    await page[way]();
    assert.ok(!page.dialog());
  });
}
