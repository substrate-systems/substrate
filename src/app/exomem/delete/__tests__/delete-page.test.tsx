import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

// The page the deletion email opens. This runner loads no CSS, so stylesheets are stood in for,
// and so are the drawings and the unlock dialog, which has its own tests.
const SRC = new URL("../../../../", import.meta.url);
before(() => {
  for (const folder of ["app/exomem/", "components/exomem/"])
    for (const file of readdirSync(new URL(folder, SRC), { recursive: true }) as string[])
      if (file.endsWith(".module.css"))
        mock.module(new URL(folder + file, SRC).href, { defaultExport: {} });
  for (const name of ["FlowField", "PairedTiles", "Wordmark", "ThemeToggle", "Mark"])
    mock.module(`../../../../components/exomem/${name}`, { namedExports: { [name]: () => null } });
  mock.module("next/dynamic", {
    defaultExport: () => () => createElement("div", { id: "unlock-dialog" }),
  });
});
after(() => mock.reset());

/** Opens the link of a deletion email and confirms; `answers` are the server's, by path. */
async function confirmDeletion(
  answers: Record<string, { status: number; body: unknown } | TypeError>
) {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: `http://localhost/exomem/delete#token=${"a".repeat(43)}`,
    pretendToBeVisual: true,
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string) => {
      const answer = answers[new URL(String(url), "http://localhost").pathname];
      if (answer instanceof TypeError) throw answer;
      return new Response(JSON.stringify(answer?.body ?? {}), { status: answer?.status ?? 503 });
    },
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { default: DeleteClient } = await import("../delete-client");
  const root = createRoot(document.getElementById("mount")!);
  await act(async () => root.render(createElement(DeleteClient)));
  const press = (label: string) =>
    act(async () => {
      const button = [...document.querySelectorAll("button")].find((candidate) =>
        candidate.textContent?.startsWith(label)
      )!;
      button.focus();
      button.click();
      for (let turn = 0; turn < 20; turn += 1)
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
  await press("Permanently delete");
  return {
    press,
    async close() {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

const LOCK = "/api/exomem/cloud/lock";
const NOT_LOCKED = { status: 404, body: { error: { code: "NOT_FOUND", message: "none" } } };

// Catches a refused confirmation that leaves the focus nowhere, and one that calls an expired link
// a started deletion.
for (const [code, title, started] of [
  ["EXOMEM_SESSION_INVALID", "Your sign-in has ended", true],
  ["ACCESS_TOKEN_INVALID", "Delete your Evermatter?", false],
] as const)
  it(`takes the focus to the title when the confirmation is refused: ${code}`, async () => {
    const page = await confirmDeletion({
      [LOCK]: NOT_LOCKED,
      "/api/evermatter/deletion/confirm": {
        status: 401,
        body: { error: { code, message: "Refused." } },
      },
    });
    try {
      assert.equal(document.querySelector("h1")!.textContent, title);
      assert.equal(/Deletion may have started/.test(document.body.textContent!), started);
      assert.ok(document.body.textContent!.includes("request a fresh deletion email"));
      assert.equal(document.activeElement, document.querySelector("h1"));
    } finally {
      await page.close();
    }
  });

// Catches an unlock dialog without Evermatter's focus ring, which its page's class gives.
it("draws the unlock dialog in Evermatter's own colours", async () => {
  const page = await confirmDeletion({
    [LOCK]: {
      status: 200,
      body: {
        success: true,
        cellId: "cell",
        tenantId: "tenant",
        ceremonyKeyRegistered: true,
        enabled: true,
        enabledAt: null,
        rootKeyVersion: 1,
        savedCodeConfirmed: true,
        totpRequired: false,
        totpLocked: false,
        nextCodeKeyVersion: 1,
        activeCodeKeys: [],
        passwordPausedUntil: null,
        passwordFloorGuesses: 1,
        sessionId: "session",
        serverNow: "2027-01-01T00:00:00.000Z",
      },
    },
  });
  try {
    assert.ok(document.querySelector(".brand-evermatter #unlock-dialog"), document.body.innerHTML);
  } finally {
    await page.close();
  }
});

// Catches a page that says nothing of the deletion when neither its reply nor the reread arrives.
for (const [signIn, status, title] of [
  ["has ended", 401, "Your sign-in has ended"],
  ["still works", 200, "Delete your Evermatter?"],
] as const)
  it(`offers to check again after a lost reply and a failed read; the sign-in ${signIn}`, async () => {
    const answers: Parameters<typeof confirmDeletion>[0] = {
      [LOCK]: NOT_LOCKED,
      "/api/evermatter/deletion/confirm": new TypeError("lost reply"),
      "/api/evermatter/status": new TypeError("offline"),
    };
    const page = await confirmDeletion(answers);
    try {
      assert.match(document.body.textContent!, /Deletion may have started/);
      answers["/api/evermatter/status"] = {
        status,
        body: { status: { state: "ready", code: "CELL_READY", retryable: false } },
      };
      await page.press("Check again");
      assert.equal(document.querySelector("h1")!.textContent, title);
      assert.equal(document.activeElement, document.querySelector("h1"));
    } finally {
      await page.close();
    }
  });

// Catches a server fault shown as a plain error, although the deletion may have been saved.
for (const [signIn, status, title, said] of [
  ["has ended", 401, "Your sign-in has ended", /Deletion may have started/],
  ["still works", 200, "Delete your Evermatter?", /Deletion hasn’t started yet, but it still may/],
] as const)
  it(`says what the reread shows after a server fault; the sign-in ${signIn}`, async () => {
    const page = await confirmDeletion({
      [LOCK]: NOT_LOCKED,
      "/api/evermatter/deletion/confirm": {
        status: 500,
        body: { error: { code: "INTERNAL_ERROR", message: "unexpected server error" } },
      },
      "/api/evermatter/status": {
        status,
        body: { status: { state: "ready", code: "CELL_READY", retryable: false } },
      },
    });
    try {
      assert.equal(document.querySelector("h1")!.textContent, title);
      assert.match(document.body.textContent!, said);
    } finally {
      await page.close();
    }
  });
