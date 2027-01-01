import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, before, it, mock } from "node:test";
import { JSDOM, VirtualConsole } from "jsdom";
import { act, createElement } from "react";
import { recoveryHomeCopy } from "../copy";

// This runner loads no CSS, so stylesheets are stood in for, and so are the drawings.
const SRC = new URL("../../../../", import.meta.url);
before(() => {
  for (const folder of ["app/exomem/", "components/exomem/"])
    for (const file of readdirSync(new URL(folder, SRC), { recursive: true }) as string[])
      if (file.endsWith(".module.css"))
        mock.module(new URL(folder + file, SRC).href, { defaultExport: {} });
  for (const name of ["AliveGraph", "Wordmark", "ThemeToggle", "Mark"])
    mock.module(`../../../../components/exomem/${name}`, {
      namedExports: { [name]: () => null, fireAlive: () => {} },
    });
  mock.module("../../home/home-web", { namedExports: { HomeWeb: () => null } });
});
after(() => mock.reset());

const refusal = (status: number, code: string) => async () =>
  new Response(JSON.stringify({ success: false, error: { code } }), { status });

/** Signs out of a recovery with `answer` as the server's; returns whether the page left and what it says. */
async function signOut(answer: () => Promise<Response>) {
  let left = false;
  const virtualConsole = new VirtualConsole();
  // jsdom reports a navigation instead of making it.
  virtualConsole.on("jsdomError", (error) => {
    left ||= /navigation/i.test(error.message);
  });
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/home",
    pretendToBeVisual: true,
    virtualConsole,
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    self: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string) =>
      String(url).endsWith("/recovery/sign-out") ? answer() : refusal(503, "UNAVAILABLE")(),
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { RecoveryHome } = await import("../recovery-home");
  const root = createRoot(document.getElementById("mount")!);
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  try {
    await act(async () => root.render(createElement(RecoveryHome)));
    await settle();
    await act(async () => {
      [...document.querySelectorAll("button")]
        .find((button) => button.textContent === "Sign out")!
        .click();
    });
    await settle();
    return { left, said: document.querySelector('[role="alert"]')?.textContent ?? "" };
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, original] of originals)
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
  }
}

it("stays and says so when the sign-out of a recovery fails or gets no answer", async () => {
  for (const answer of [
    refusal(500, "INTERNAL_ERROR"),
    async () => Promise.reject(new TypeError("fetch failed")),
  ])
    assert.deepEqual(await signOut(answer), { left: false, said: recoveryHomeCopy.signOutFailed });
});

it("goes to sign-in when the recovery ended, now or before", async () => {
  for (const answer of [
    async () => new Response(JSON.stringify({ success: true })),
    refusal(401, "RECOVERY_SESSION_INVALID"),
  ])
    assert.deepEqual(await signOut(answer), { left: true, said: "" });
});
