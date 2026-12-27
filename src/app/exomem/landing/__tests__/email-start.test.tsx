import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ComponentProps } from "react";

/** The addresses that the router was asked to open. */
let opened: string[] = [];
/** How many fields say that they can use a bot check. */
let checksUsed = 0;

before(() => {
  for (const path of ["../EmailStart.module.css", "../base.module.css"])
    mock.module(path, { defaultExport: {} });
  mock.module("next/link", {
    defaultExport: ({ children, href, onClick }: ComponentProps<"a">) =>
      createElement("a", { href, onClick }, children),
  });
  mock.module("next/navigation", {
    namedExports: {
      useRouter: () => ({ push: (href: string) => opened.push(href) }),
      useSelectedLayoutSegment: () => null,
    },
  });
  mock.module("../../../../lib/analytics", { namedExports: { switchAnalyticsOff: () => {} } });
  mock.module("../../_journey/turnstile", {
    namedExports: {
      botCheck: {
        prepare: () => {},
        use: () => {
          checksUsed += 1;
          return () => void (checksUsed -= 1);
        },
      },
    },
  });
});
after(() => mock.reset());

/** The landing's way in, for a visitor who is not signed in. */
async function openLanding() {
  opened = [];
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window,
    document: window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async () => Response.json({ authenticated: false }),
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  /** Runs it, and then lets the page do what it does by itself, one step after another. */
  const settle = async (run: () => void) => {
    await act(async () => run());
    for (let step = 0; step < 5; step += 1)
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  };
  // React DOM reads the browser it runs in when it loads, so it loads after the globals.
  const { createRoot } = await import("react-dom/client");
  const { LandingSession } = await import("../LandingSession");
  const { EmailStart } = await import("../EmailStart");
  const root = createRoot(window.document.getElementById("mount")!);
  await settle(() =>
    root.render(
      <LandingSession className="">
        <EmailStart />
      </LandingSession>
    )
  );
  return {
    openField: () => settle(() => window.document.querySelector("a")!.click()),
    /** Leaves the empty field, which closes it. */
    leaveField: () => settle(() => window.document.querySelector("input")!.blur()),
    /** Types an address and presses "Email me a code". */
    async send(address: string) {
      window.document.querySelector("input")!.value = address;
      await settle(() => window.document.querySelector("form")!.requestSubmit());
    },
    /** Shows the page as it was left, as Back from another document does. */
    comeBack: () =>
      settle(() =>
        window.dispatchEvent(Object.assign(new window.Event("pageshow"), { persisted: true }))
      ),
    async close() {
      await act(async () => root.unmount());
      window.close();
      for (const [key, descriptor] of originals)
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    },
  };
}

// The router can open the sign-in page as a new document, and Back then shows this one as it was
// left. Catches a button that is dead from then on, and a double press that goes there twice.
it("goes to the sign-in page once for a double press, and again after a way back", async () => {
  const landing = await openLanding();
  try {
    await landing.openField();
    await landing.send("person@example.com");
    await landing.send("person@example.com");
    assert.equal(opened.length, 1);

    await landing.comeBack();
    await landing.openField();
    await landing.send("other@example.com");
    assert.equal(opened.length, 2);
  } finally {
    await landing.close();
  }
});

// Catches a visitor who touched the field once and whose bot check goes on through every page.
it("uses the bot check only while the field is open", async () => {
  const landing = await openLanding();
  try {
    assert.equal(checksUsed, 0);
    await landing.openField();
    assert.equal(checksUsed, 1);
    await landing.leaveField();
    assert.equal(checksUsed, 0);
    await landing.openField();
  } finally {
    await landing.close();
  }
  assert.equal(checksUsed, 0, "the page has gone");
});
