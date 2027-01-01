import assert from "node:assert/strict";
import { afterEach, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import type { PasskeyView } from "@/lib/exomem-hosted/passkeys";
import type { SecurityCard } from "@/lib/exomem-hosted/security-card";
import { lockCopy } from "../../_lock/copy";
import type { FactorTask } from "../factor-flow";

// The reply to a save does not settle whether the server holds the passkey: it can get lost, and a
// browser can send a finished save again. The flow reads the card and acts on that.
const NEW_CREDENTIAL = "BQYHCA";
const dropped: string[] = [];
let restore: (() => Promise<void>) | null = null;

const passkey = (id: string, credentialId: string): PasskeyView => ({
  id,
  credentialId,
  name: "Work laptop",
  attachment: "platform",
  transports: ["internal"],
  aaguid: "00000000-0000-0000-0000-000000000000",
  backupEligible: true,
  backedUp: true,
  userVerified: true,
  prfEnabled: "unknown",
  createdAt: new Date().toISOString(),
  lastUsedAt: null,
  status: { state: "active" },
});

const card: SecurityCard = {
  session: "owner",
  pendingEnrolment: false,
  passkeys: [passkey("a1", "AQIDBA")],
  authenticatorApp: null,
  codeKeys: [{ id: "c1", kind: "recovery", version: 1, createdAt: new Date().toISOString() }],
  highestCodeKeyVersion: 1,
  methods: ["passkey"],
  authenticatedAt: new Date().toISOString(),
  mailboxProofUntil: null,
  factorCheckedAt: new Date().toISOString(),
  recommendationDismissedAt: null,
  recovery: null,
  reset: null,
};
const withNew = { ...card, passkeys: [...card.passkeys, passkey("b2", NEW_CREDENTIAL)] };

before(() => {
  for (const path of [
    "../factors.module.css",
    "../../home/home.module.css",
    "../../../../components/exomem/phone.module.css",
    "../../../../components/exomem/Button.module.css",
    "../../../../components/exomem/CodeSlots.module.css",
    "../../../../components/exomem/Modal.module.css",
    "../../../../components/exomem/TextField.module.css",
    "../../../../components/exomem/Transitions.module.css",
  ])
    mock.module(path, { defaultExport: {} });
  mock.module("../ceremony", {
    namedExports: {
      CeremonyError: class CeremonyError extends Error {},
      authenticate: async () => assert.fail("no sign-in here"),
      cancelCeremony: () => undefined,
      register: async () => ({ id: NEW_CREDENTIAL }),
      sendAssertion: async () => assert.fail("no sign-in here"),
      signalUnknownCredential: (_rpId: string, id: string) => void dropped.push(id),
    },
  });
});

afterEach(async () => {
  await restore?.();
  restore = null;
  dropped.length = 0;
  mock.restoreAll();
});

async function addPasskey(
  save: () => Promise<Response>,
  fresh: SecurityCard | null,
  shown: SecurityCard = card,
  task: FactorTask = { op: "add_passkey", kind: "passkey" },
  person?: (body: HTMLElement) => Promise<void>
) {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  Object.assign(dom.window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
    close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    requestAnimationFrame: () => 1,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  let saves = 0;
  mock.method(globalThis, "fetch", async (path: string) => {
    if (path.endsWith("/options"))
      return Response.json({ success: true, options: { rp: { id: "localhost" } } });
    if (path.endsWith("/factors/app")) return Response.json({ success: true, ...enrolment });
    saves += 1;
    return save();
  });
  const outcomes: string[] = [];
  let recovered = false;
  const { createRoot } = await import("react-dom/client");
  const { FactorFlow } = await import("../factor-flow");
  const root = createRoot(dom.window.document.getElementById("mount")!);
  restore = async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  await act(async () =>
    root.render(
      createElement(FactorFlow, {
        task,
        card: shown,
        tenantId: "44444444-4444-4444-8444-444444444444",
        email: "owner@example.com",
        passkeysOffered: true,
        lockOn: false,
        onChanged: async (outcome = "settled") => {
          outcomes.push(outcome);
          // Without a card to give, the first read fails and the next one finds the new passkey.
          return fresh ?? (outcomes.length === 1 ? null : withNew);
        },
        onRecovered: () => void (recovered = true),
        onClose: () => undefined,
        onSignedOut: () => assert.fail("the session stays valid"),
      })
    )
  );
  const pause = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  if (task.op === "add_app") {
    const field = () => dom.window.document.querySelector("input");
    for (let waited = 0; waited < 5_000 && !field(); waited += 20) await pause();
    const input = field()!;
    const value = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!;
    await act(async () => {
      value.set!.call(input, "123456");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  }
  for (let waited = 0; waited < 5_000 && outcomes.length === 0; waited += 20) await pause();
  await pause();
  if (person) {
    await act(() => person(dom.window.document.body));
    await pause();
  }
  return {
    outcomes,
    saves,
    recovered,
    failed: dom.window.document.body.textContent!.includes("That didn’t finish"),
    notYet: dom.window.document.body.textContent!.includes(lockCopy.notSavedYet),
  };
}

const enrolment = {
  authenticatorId: "55555555-5555-4555-8555-555555555555",
  uri: "otpauth://totp/Evermatter:owner?secret=JBSWY3DPEHPK3PXP&issuer=Evermatter",
  secretText: "JBSWY3DPEHPK3PXP",
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
};
const recovery: SecurityCard = { ...card, session: "recovery", methods: ["code_key"] };
const lost = async () => new Response('{"success":true,"passk');
const refused = async () =>
  Response.json({ success: false, error: { code: "CEREMONY_REFUSED" } }, { status: 409 });

it("finishes when the reply got lost and the card lists the passkey", async () => {
  const { outcomes, failed } = await addPasskey(lost, withNew);
  assert.equal(outcomes[0], "open");
  assert.equal(failed, false);
  assert.deepEqual(dropped, []);
});

it("asks to try again after a lost reply, and leaves the passkey with its provider", async () => {
  const { outcomes, notYet } = await addPasskey(lost, card);
  assert.deepEqual(outcomes, ["open"]);
  assert.equal(notYet, true);
  assert.deepEqual(dropped, []);
});

it("drops a refused passkey that the card does not list", async () => {
  const { failed } = await addPasskey(refused, card);
  assert.equal(failed, true);
  assert.deepEqual(dropped, [NEW_CREDENTIAL]);
});

it("keeps a passkey whose finished save the browser sent again", async () => {
  const { failed } = await addPasskey(refused, withNew);
  assert.equal(failed, false);
  assert.deepEqual(dropped, []);
});

it("leaves the recovery page when the save that lost its reply ended the recovery", async () => {
  const { recovered } = await addPasskey(lost, withNew, recovery);
  assert.equal(recovered, true);
});

it("reads the card before another try when the first read failed", async () => {
  const { recovered, saves } = await addPasskey(lost, null, recovery, undefined, async (body) => {
    const again = [...body.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again"
    );
    assert.ok(again);
    again.click();
  });
  assert.equal(recovered, true);
  assert.equal(saves, 1, "the second try registers no other passkey");
});

it("leaves the recovery page when the authenticator app's lost reply ended the recovery", async () => {
  const { recovered } = await addPasskey(lost, card, recovery, { op: "add_app" });
  assert.equal(recovered, true);
});
