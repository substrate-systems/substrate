import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode } from "react";

before(() => {
  mock.module("../EmailStart.module.css", { defaultExport: { waiting: "waiting" } });
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
});
after(() => mock.reset());

// The link's own label is all that a person sees of the session read, so a label that changes
// while nothing has changed for them, or stays when it has, is the fault.
it("shows the last answer until the next read has one, and none when it fails or gives up", async () => {
  const dom = new JSDOM('<div id="mount"></div>', { url: "http://localhost/exomem" });
  const { window } = dom;
  let answer: (response: Response) => void = () => {};
  let giveUp = () => {};
  Object.assign(window, {
    setTimeout: (run: () => void, ms: number) => {
      if (ms) giveUp = run;
      else run();
      return 0;
    },
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window,
    document: window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (_url: string, { signal }: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        answer = resolve;
        signal!.addEventListener("abort", () => reject(signal!.reason));
      }),
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const settle = (run: () => void) =>
    act(async () => {
      run();
      await new Promise((resolve) => setImmediate(resolve));
    });
  const label = () => window.document.querySelector("a span span:not(.waiting)")!.textContent;
  const comeBack = () => settle(() => window.dispatchEvent(new window.Event("focus")));
  try {
    const { createRoot } = await import("react-dom/client");
    const { LandingAccountLink, LandingSession } = await import("../LandingSession");
    const root = createRoot(window.document.getElementById("mount")!);
    await settle(() =>
      root.render(
        <LandingSession className="">
          <LandingAccountLink className="" />
        </LandingSession>
      )
    );
    assert.equal(label(), "Open");
    await settle(() => answer(Response.json({ authenticated: true })));
    assert.equal(label(), "Home");

    await comeBack();
    assert.equal(label(), "Home");
    await settle(() => answer(Response.json({ authenticated: false })));
    assert.equal(label(), "Sign in");

    await comeBack();
    assert.equal(label(), "Sign in");
    await settle(() => answer(new Response("{}", { status: 503 })));
    assert.equal(label(), "Open");

    await comeBack();
    await settle(() => answer(Response.json({ authenticated: true })));
    await comeBack();
    await settle(() => giveUp());
    assert.equal(label(), "Open");
    await act(async () => root.unmount());
  } finally {
    for (const [key, descriptor] of originals)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    window.close();
  }
});
