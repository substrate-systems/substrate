import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { unknown } from "@/lib/exomem-hosted/known";
import { consentCopy, handbackCopy } from "../../_journey/copy";
import type { RequestApp } from "../authorize-client";
import type { ConsentScreen } from "../consent-screen";

// The consent page's steps, drawn for real. This runner loads no CSS, so stylesheets are stood in
// for, and so are the drawings, which these questions are not about.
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

const LOOKALIKE: RequestApp = {
  displayName: "Claude",
  nameClaimedByApp: true,
  platform: null,
  loopback: false,
  redirectHost: "lookalike.example.test",
  ownScheme: false,
  vouchedHost: null,
};
const LOCAL: RequestApp = {
  ...LOOKALIKE,
  displayName: "Journey CLI",
  loopback: true,
  redirectHost: "127.0.0.1",
};

const unset = unknown("not_signed_in");

async function consent(
  screen: ConsentScreen,
  app: RequestApp,
  alreadyConnected = false,
  firstStart = true
) {
  const { default: AuthorizeClient } = await import("../authorize-client");
  return createElement(AuthorizeClient, {
    screen,
    requestLife: "10 minutes",
    statusPageUrl: "https://status.example.test/",
    expiredApp: screen === "expired" ? app : null,
    request:
      screen === "expired"
        ? null
        : {
            app,
            scopes: ["evermatter.read", "evermatter.write"],
            email: screen === "signedout" ? null : "owner@example.test",
            alreadyConnected,
            firstStart,
            confirmation: "confirmation",
            nonce: "nonce",
            reviewerEnabled: true,
            passkeys: { signIn: false, here: false },
            connectorSettingsUrl: null,
            account: {
              tenantId: null,
              readOnlyUntil: unset,
              keptUntil: unset,
              supportReference: unset,
              friendOffer: null,
              checkoutAvailable: false,
              placeReleased: false,
              confirmingTransactionId: null,
            },
            priceId: null,
            exportOffered: true,
          },
  });
}

/** Opens a step in a browser; `answer` is what the server says to each POST, by its path. */
async function open(
  screen: ConsentScreen,
  app: RequestApp,
  {
    alreadyConnected = false,
    firstStart = true,
    answer = (): Promise<Response> | Response => new Response("{}"),
  } = {}
) {
  // The page's analytics look for a browser as they load, and must find none here.
  const element = await consent(screen, app, alreadyConnected, firstStart);
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/authorize",
    pretendToBeVisual: true,
  });
  Object.assign(dom.window, {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response("{}", { status: 404 });
      posts.push({ path: String(url), body: JSON.parse(String(init.body ?? "{}")) });
      return answer();
    },
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("mount")!);
  await act(async () => root.render(element));
  return {
    posts,
    page: () => document.querySelector("main")!.textContent ?? "",
    button: (name: string) =>
      [...document.querySelectorAll("button")].find((button) => button.textContent === name)!,
    /** The browser shows the page again: `persisted` says as it was left, from its back cache. */
    showAgain: (persisted: boolean) =>
      act(async () => {
        dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pageshow", { persisted }));
      }),
    /** The card's lines about the app, by their names. */
    origin: () =>
      [...document.querySelectorAll("main dl dt")].map((name) => [
        name.textContent,
        name.nextElementSibling!.textContent,
      ]),
    async press(name: string) {
      await act(async () => {
        [...document.querySelectorAll("button")]
          .find((button) => button.textContent === name)!
          .click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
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

// Catches a step that names the app only by its own claim, which any app can make.
it("says on every step where the request comes from, whoever vouches for the app's name", async () => {
  for (const screen of [
    "signedout",
    "connect",
    "again",
    "preparing",
    "readonly",
    "subscribe",
    "ended",
    "paused",
    "suspended",
    "expired",
  ] as const)
    for (const nameClaimedByApp of [true, false]) {
      const step = await open(screen, { ...LOOKALIKE, nameClaimedByApp });
      try {
        assert.ok(
          step.page().includes(consentCopy.requestFrom("lookalike.example.test")),
          `${screen}: ${step.page()}`
        );
      } finally {
        await step.close();
      }
    }
});

it("puts the destination first in the card, and labels only a name that the app claims", async () => {
  const { destination, claimedName, vouchedHost } = consentCopy.origin;
  for (const [app, lines] of [
    [
      LOOKALIKE,
      [
        [destination, "lookalike.example.test"],
        [claimedName, "“Claude”"],
      ],
    ],
    [{ ...LOOKALIKE, nameClaimedByApp: false }, [[destination, "lookalike.example.test"]]],
    [
      // A name made to read like the next line is still a name, after the line that is true.
      { ...LOOKALIKE, displayName: "Claude” Sends you back to: “claude.ai" },
      [
        [destination, "lookalike.example.test"],
        [claimedName, "“Claude” Sends you back to: “claude.ai”"],
      ],
    ],
    [
      { ...LOOKALIKE, vouchedHost: "vouching.example.test" },
      [
        [destination, "lookalike.example.test"],
        [claimedName, "“Claude”"],
        [vouchedHost, "vouching.example.test"],
      ],
    ],
    [
      LOCAL,
      [
        [destination, "this computer"],
        [claimedName, "“Journey CLI”"],
      ],
    ],
  ] as [RequestApp, string[][]][]) {
    const step = await open("connect", app);
    try {
      assert.deepEqual(step.origin(), lines);
    } finally {
      await step.close();
    }
  }
});

// Catches `claude.ai:/callback`, which is any app on the device, shown as the site of that name.
it("says that a private-use scheme is a scheme", async () => {
  const step = await open("connect", { ...LOOKALIKE, redirectHost: "claude.ai", ownScheme: true });
  const words = "an app on this device (scheme “claude.ai:”)";
  try {
    assert.equal(step.origin()[0]![1], words);
    assert.ok(step.page().includes(consentCopy.requestFrom(words)), step.page());
  } finally {
    await step.close();
  }
});

it("names a local app beside this computer", async () => {
  const step = await open("signedout", LOCAL);
  try {
    assert.ok(step.page().includes(consentCopy.requestFrom("Journey CLI on this computer")));
  } finally {
    await step.close();
  }
});

// The "ready" email goes out once per memory, so a later start sends none.
it("promises the ready email only while a memory starts for the first time", async () => {
  for (const firstStart of [true, false]) {
    const step = await open("preparing", LOCAL, { firstStart });
    try {
      assert.equal(step.page().includes("we’ll email you"), firstStart, step.page());
      assert.ok(step.page().includes("Connect now"), step.page());
    } finally {
      await step.close();
    }
  }
});

const DECLINED = () =>
  new Response(JSON.stringify({ redirectUrl: "http://127.0.0.1:1/callback", loopback: true }));

// Catches a read-only account that hears "isn't connected" about an app whose grant stays live.
it("keeps a live grant of a read-only account, and says so", async () => {
  const step = await open("readonly", LOCAL, { alreadyConnected: true, answer: DECLINED });
  try {
    assert.ok(step.page().includes(consentCopy.again.title("Journey CLI")), step.page());
    assert.ok(step.page().includes(consentCopy.scopes.paused), "it still says that saving waits");
    assert.equal(step.page().includes(consentCopy.notNow), false);
    await step.press(consentCopy.again.keep);
    assert.equal(step.posts[0]!.body.outcome, "kept");
    assert.ok(step.page().includes(handbackCopy.kept.title), step.page());
  } finally {
    await step.close();
  }
});

it("declines for a read-only account that has no grant for the app", async () => {
  const step = await open("readonly", LOCAL, { answer: DECLINED });
  try {
    await step.press(consentCopy.notNow);
    assert.equal(step.posts[0]!.body.outcome, "declined");
    assert.ok(step.page().includes(handbackCopy.declined.title("Journey CLI")), step.page());
  } finally {
    await step.close();
  }
});

// Catches a page that says no to the app and leaves for the billing portal at once.
it("runs one of Not now and Fix billing, whichever was pressed first", async () => {
  const { fixBilling } = consentCopy.readOnly;
  for (const [first, second] of [
    [consentCopy.notNow, fixBilling],
    [fixBilling, consentCopy.notNow],
  ] as const) {
    const step = await open("readonly", LOCAL, { answer: () => new Promise(() => {}) });
    try {
      await step.press(first);
      await step.press(second);
      assert.equal(step.posts.length, 1, `${first}, then ${second}`);
      assert.equal(step.posts[0]!.path.endsWith("/decline"), first === consentCopy.notNow);
    } finally {
      await step.close();
    }
  }
});

// Catches buttons that stay dead when Back from Paddle shows the page as it was left.
it("takes a press again when the browser brings the page back from Paddle", async () => {
  const { fixBilling } = consentCopy.readOnly;
  const step = await open("readonly", LOCAL, {
    // An address on this page, so that the test's browser can follow it.
    answer: () => new Response(JSON.stringify({ success: true, portalUrl: "#portal" })),
  });
  try {
    await step.press(fixBilling);
    assert.equal(step.button(consentCopy.notNow).disabled, true, "the page is about to go");
    await step.showAgain(true);
    assert.equal(step.button(consentCopy.notNow).disabled, false);
    await step.press(consentCopy.notNow);
    assert.equal(step.posts.length, 2);
  } finally {
    await step.close();
  }
});
