import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, afterEach, before, beforeEach, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import {
  ceremonyArgumentHash,
  type CeremonyArguments,
  type CeremonyProof,
} from "@/lib/exomem-hosted/ceremony-proof";
import { verifyEd25519 } from "@/lib/exomem-hosted/ed25519-verify";
import { HostedBrowserError } from "@/lib/exomem-hosted/hosted-browser";
import { passwordCheckMessage } from "@/lib/exomem-hosted/lock-formats";
import { proofValid } from "@/lib/exomem-hosted/tenant-lock";
import { base64url, fromBase64url } from "../lock-format";
import { lockCopy } from "../copy";

const CELL = "abcdefghijklmn23";
const TENANT = "44444444-4444-4444-8444-444444444444";
const SESSION = "55555555-5555-4555-8555-555555555555";
const PASSWORD = "violet-quarry-ninety-lantern-drizzle";

function refusal(code: string, message: string, status = 409): never {
  throw new HostedBrowserError({ code, message }, status);
}

function bytesFromHex(text: string): Uint8Array {
  const out = new Uint8Array(text.length / 2);
  for (let index = 0; index < out.length; index += 1)
    out[index] = parseInt(text.slice(index * 2, index * 2 + 2), 16);
  return out;
}

type StoredWrap = {
  wrapId: string;
  method: CeremonyArguments["enrolLockWrap"]["method"];
  arguments: CeremonyArguments["enrolLockWrap"];
};

function lockApiDouble() {
  const state = {
    ceremonyPublicKey: null as string | null,
    keyCheckValue: null as string | null,
    enabled: false,
    wraps: [] as StoredWrap[],
    activeCodeKeys: [
      { kind: "contact" as const, version: 1, publicKey: randomBytes(32).toString("hex") },
    ] as { kind: "recovery" | "contact"; version: number; publicKey: string }[],
    emailPassed: false,
    challenges: new Map<string, { operation: string; argumentHash: string; consumed: boolean }>(),
    proofIssueTimes: [] as number[],
    passwordChallenges: new Map<string, { consumed: boolean }>(),
    nextWrap: 1,
  };

  function status() {
    return {
      cellId: CELL,
      tenantId: TENANT,
      ceremonyKeyRegistered: state.ceremonyPublicKey !== null,
      enabled: state.enabled,
      enabledAt: state.enabled ? "2026-12-12T12:00:00.000Z" : null,
      rootKeyVersion: state.ceremonyPublicKey ? 1 : null,
      savedCodeConfirmed: state.wraps.some((wrap) => wrap.method === "recovery_code"),
      totpRequired: false,
      nextCodeKeyVersion: Math.max(0, ...state.activeCodeKeys.map((key) => key.version)) + 1,
      activeCodeKeys: state.activeCodeKeys,
      passwordPausedUntil: null,
      passwordFloorGuesses: 10_000_000_000,
      sessionId: SESSION,
      serverNow: new Date().toISOString(),
      readAt: Date.now(),
      waitHours: 168,
      wait: null,
      wraps: state.wraps.map((wrap) => ({
        wrapId: wrap.wrapId,
        method: wrap.method,
        ...(wrap.arguments.credentialId ? { credentialId: wrap.arguments.credentialId } : {}),
        createdAt: "2026-12-12T12:00:00.000Z",
      })),
    };
  }

  function issue(args: { operation: string; arguments: never }) {
    const challenge = base64url(randomBytes(32));
    state.challenges.set(challenge, {
      operation: args.operation,
      argumentHash: ceremonyArgumentHash(args.operation as never, args.arguments as never),
      consumed: false,
    });
    return Promise.resolve({
      challenge,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      sessionId: SESSION,
    });
  }

  function consume<
    O extends
      | "registerCeremonyKey"
      | "firstTenantLockedStatement"
      | "enrolLockWrap"
      | "removeLockWrap",
  >(operation: O, args: CeremonyArguments[O], proof: CeremonyProof) {
    const challenge = state.challenges.get(proof.challenge);
    if (
      !challenge ||
      challenge.consumed ||
      challenge.operation !== operation ||
      challenge.argumentHash !== ceremonyArgumentHash(operation, args)
    ) {
      refusal("CEREMONY_PROOF_REFUSED", "the ceremony proof was refused", 403);
    }
    challenge.consumed = true;
  }

  function verify<
    O extends
      | "registerCeremonyKey"
      | "firstTenantLockedStatement"
      | "enrolLockWrap"
      | "removeLockWrap",
  >(
    operation: O,
    args: CeremonyArguments[O],
    proof: CeremonyProof,
    publicKeyHex = state.ceremonyPublicKey
  ) {
    consume(operation, args, proof);
    state.proofIssueTimes.push(proof.iat);
    if (
      !publicKeyHex ||
      !proofValid(Buffer.from(bytesFromHex(publicKeyHex)), {
        cellId: CELL,
        operation,
        arguments: args,
        sessionId: SESSION,
        proof,
      })
    ) {
      refusal("CEREMONY_PROOF_REFUSED", "the ceremony proof was refused", 403);
    }
  }

  return {
    state,
    readLockStatus: () => Promise.resolve(status()),
    issueLockChallenge: issue,
    registerLockCeremonyKey(input: {
      publicKey: string;
      keyCheckValue: string;
      rootKeyVersion: number;
      proof: CeremonyProof;
    }) {
      const args = {
        publicKey: input.publicKey,
        keyCheckValue: input.keyCheckValue,
        rootKeyVersion: input.rootKeyVersion,
      };
      verify("registerCeremonyKey", args, input.proof, input.publicKey);
      state.ceremonyPublicKey = input.publicKey;
      state.keyCheckValue = input.keyCheckValue;
      return Promise.resolve();
    },
    enrolLockWrap(input: { arguments: CeremonyArguments["enrolLockWrap"]; proof: CeremonyProof }) {
      verify("enrolLockWrap", input.arguments, input.proof);
      if (input.arguments.codeKey) {
        state.activeCodeKeys = state.activeCodeKeys.filter(
          (key) => key.kind !== input.arguments.codeKey!.kind
        );
        state.activeCodeKeys.push(input.arguments.codeKey);
      }
      state.wraps = state.wraps.filter((wrap) => wrap.method !== input.arguments.method);
      state.wraps.push({
        wrapId: `00000000-0000-4000-8000-${String(state.nextWrap++).padStart(12, "0")}`,
        method: input.arguments.method,
        arguments: input.arguments,
      });
      return Promise.resolve({ wrapId: state.wraps.at(-1)!.wrapId });
    },
    enableTenantLock(input: {
      recipient: string;
      codeKeys: CeremonyArguments["firstTenantLockedStatement"]["codeKeys"];
      proof: CeremonyProof;
    }) {
      if (!state.emailPassed)
        refusal("EMAIL_CHECK_REQUIRED", "a fresh email check is required", 403);
      const args = { recipient: input.recipient, codeKeys: input.codeKeys };
      verify("firstTenantLockedStatement", args, input.proof);
      const keyJson = (key: { kind: string; version: number; publicKey: string }) =>
        JSON.stringify({ kind: key.kind, version: key.version, publicKey: key.publicKey });
      assert.deepEqual(
        input.codeKeys.map(keyJson).sort(),
        state.activeCodeKeys.map(keyJson).sort(),
        "the enable ceremony offers exactly the active code keys"
      );
      if (!state.activeCodeKeys.some((key) => key.kind === "recovery"))
        refusal("TENANT_LOCK_NOT_READY", "not ready");
      if (!state.wraps.some((wrap) => wrap.method === "password" || wrap.method === "prf_passkey"))
        refusal("TENANT_LOCK_NOT_READY", "not ready");
      state.enabled = true;
      return Promise.resolve({
        statement: "statement",
        generation: 1,
        expiresAt: "2026-12-15T12:00:00.000Z",
      });
    },
    issuePasswordUnlockChallenge() {
      const wrap = state.wraps.find((item) => item.method === "password");
      if (!wrap?.arguments.password) refusal("NOT_FOUND", "not found", 404);
      const challenge = base64url(randomBytes(32));
      state.passwordChallenges.set(challenge, { consumed: false });
      return Promise.resolve({
        challenge,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        salt: wrap.arguments.password.salt,
        memoryKiB: wrap.arguments.password.memoryKiB,
        iterations: wrap.arguments.password.iterations,
        parallelism: wrap.arguments.password.parallelism,
      });
    },
    unlockWithPasswordCheck(input: { challenge: string; signature: string }) {
      const challenge = state.passwordChallenges.get(input.challenge);
      if (!challenge || challenge.consumed) refusal("FACTOR_REFUSED", "refused", 403);
      challenge.consumed = true;
      const wrap = state.wraps.find((item) => item.method === "password");
      const publicKey = wrap?.arguments.password?.checkPublicKey;
      if (!wrap || !publicKey || !state.keyCheckValue) refusal("NOT_FOUND", "not found", 404);
      const message = passwordCheckMessage(fromBase64url(input.challenge), CELL);
      if (!verifyEd25519(fromBase64url(publicKey), message, fromBase64url(input.signature)))
        refusal("FACTOR_REFUSED", "refused", 403);
      return Promise.resolve({
        wrapId: wrap.wrapId,
        wrap: wrap.arguments.wrap,
        keyCheckValue: base64url(bytesFromHex(state.keyCheckValue)),
        rootKeyVersion: 1,
      });
    },
    removeLockWrap(input: { wrapId: string; proof: CeremonyProof }) {
      const args = { wrapId: input.wrapId };
      verify("removeLockWrap", args, input.proof);
      const wrap = state.wraps.find((item) => item.wrapId === input.wrapId);
      if (!wrap) refusal("NOT_FOUND", "not found", 404);
      if (wrap.method === "recovery_code")
        refusal(
          "TENANT_LOCK_LAST_RECOVERY_WRAP",
          "The recovery-code wrap can be replaced but not removed."
        );
      const working = state.wraps.filter(
        (item) => item.method === "password" || item.method === "prf_passkey"
      );
      if ((wrap.method === "password" || wrap.method === "prf_passkey") && working.length <= 1)
        refusal(
          "TENANT_LOCK_LAST_UNLOCK_METHOD",
          "A locked cell needs at least one working unlock method."
        );
      state.wraps = state.wraps.filter((item) => item.wrapId !== input.wrapId);
      return Promise.resolve();
    },
    passkeyLockOptions: () => Promise.reject(new Error("passkeys are not in this test")),
    unlockWithPasskeyAssertion: () => Promise.reject(new Error("passkeys are not in this test")),
    unlockCodeWrap: () => Promise.reject(new Error("codes are not in this test")),
  };
}

let api: ReturnType<typeof lockApiDouble>;
let emailCodes: string[];
let factorPasskeys: unknown[];
let enrolmentCandidates: unknown[];

before(() => {
  for (const path of [
    "../lock.module.css",
    "../../../../components/exomem/phone.module.css",
    "../../../../components/exomem/Button.module.css",
    "../../../../components/exomem/Modal.module.css",
    "../../../../components/exomem/TextField.module.css",
    "../../../../components/exomem/Transitions.module.css",
  ])
    mock.module(path, { defaultExport: {} });
  mock.module("../../home/home-chrome.tsx", {
    namedExports: {
      Section: ({ title, children }: { title: string; children?: React.ReactNode }) =>
        createElement("section", null, createElement("h2", null, title), children),
    },
  });
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: React.ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
  mock.module("../lock-api.ts", {
    namedExports: {
      readLockStatus: () => api.readLockStatus(),
      issueLockChallenge: (input: never) => api.issueLockChallenge(input),
      registerLockCeremonyKey: (input: never) => api.registerLockCeremonyKey(input as never),
      enableTenantLock: (input: never) => api.enableTenantLock(input as never),
      enrolLockWrap: (input: never) => api.enrolLockWrap(input as never),
      removeLockWrap: (input: never) => api.removeLockWrap(input as never),
      passkeyEnrolmentCandidates: () => Promise.resolve(enrolmentCandidates),
      passkeyLockOptions: () => api.passkeyLockOptions(),
      unlockWithPasskeyAssertion: () => api.unlockWithPasskeyAssertion(),
      issuePasswordUnlockChallenge: () => api.issuePasswordUnlockChallenge(),
      unlockWithPasswordCheck: (input: never) => api.unlockWithPasswordCheck(input as never),
      unlockCodeWrap: () => api.unlockCodeWrap(),
      startLockWait: () => Promise.reject(new Error("waits are in lock-wait.test.tsx")),
      cancelLockWait: () => Promise.reject(new Error("waits are in lock-wait.test.tsx")),
      HOME_WAIT_OPERATIONS: ["export", "delete"],
    },
  });
  // The factor dialogs import the whole factor API; these tests never open one.
  mock.module("../../_factors/factor-flow.tsx", { namedExports: { ProofDialog: () => null } });
  mock.module("../../_factors/factor-api.ts", {
    namedExports: {
      sendEmailCheck: () =>
        Promise.resolve({ expiresAt: new Date(Date.now() + 600_000).toISOString() }),
      passEmailCheck: (code: string) => {
        emailCodes.push(code);
        api.state.emailPassed = true;
        return Promise.resolve();
      },
      readFactors: () => Promise.resolve({ card: { passkeys: factorPasskeys } }),
      refusalCode: (error: unknown) => (error instanceof HostedBrowserError ? error.code : null),
    },
  });
});
after(() => mock.reset());
beforeEach(() => {
  api = lockApiDouble();
  emailCodes = [];
  factorPasskeys = [];
  enrolmentCandidates = [];
});

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

async function home() {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/home",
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
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { TenantLockHome } = await import("../lock-flow");
  const root: Root = createRoot(dom.window.document.getElementById("mount")!);
  await act(async () =>
    root.render(
      createElement(TenantLockHome, {
        enabled: true,
        email: "owner@example.com",
        onSignedOut: () => assert.fail("the session stays valid"),
      })
    )
  );
  cleanup = async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };

  const text = () => dom.window.document.body.textContent ?? "";
  const button = (label: string) => {
    const buttons = [...dom.window.document.querySelectorAll("button")];
    return (
      buttons.find((element) => element.textContent === label) ??
      buttons.find((element) => element.textContent?.startsWith(label))
    );
  };
  const until = async (ready: () => unknown, what: string) => {
    for (let waited = 0; waited < 20_000; waited += 25) {
      if (ready()) return;
      await act(() => new Promise((resolve) => setTimeout(resolve, 25)));
    }
    assert.fail(`waited for ${what}; the page said: ${text()}`);
  };
  const click = async (label: string) => {
    await until(() => button(label), `the "${label}" button`);
    await act(async () => button(label)!.click());
  };
  const type = async (label: string, value: string) => {
    const field = [...dom.window.document.querySelectorAll("label")].find(
      (element) => element.textContent === label
    );
    assert.ok(field, `the "${label}" field in: ${text()}`);
    const input = dom.window.document.getElementById(field.htmlFor) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!;
    await act(async () => {
      setter.set!.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const submit = async (label: string) => {
    await until(() => button(label), `the "${label}" submit`);
    await act(async () => {
      button(label)!
        .closest("form")
        ?.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
  };
  const recoveryCode = () =>
    text().match(/[A-Z2-9]{4}(?:-[A-Z2-9]{4}){5}-[A-Z2-9]{2}/)?.[0] ?? null;
  const tapOutside = async () => {
    for (const type of ["pointerdown", "click"])
      await act(async () => {
        const event = new dom.window.MouseEvent(type, { bubbles: true, clientX: 5, clientY: 5 });
        dom.window.document.querySelector("dialog[open]")!.dispatchEvent(event);
      });
  };
  return { dom, text, button, until, click, type, submit, recoveryCode, tapOutside };
}

it("warns before setup that losing the only passkey or app device and every code loses the vault", async () => {
  const page = await home();
  await page.click("Set up the lock");
  await page.until(() => page.button("I understand the vault can be lost"), "the warning");
  assert.ok(page.text().includes(lockCopy.onlySignInFactorLoss), page.text());
});

it("signs the setup proofs on the server's clock when the device runs two minutes fast", async () => {
  // The server refuses a proof issued over 60 seconds ahead of its clock; `new Date()` keeps the
  // real time while Date.now runs fast, as on a device whose clock is wrong from the start.
  const realNow = Date.now;
  const fastClock = mock.method(Date, "now", () => realNow.call(Date) + 120_000);
  try {
    const page = await home();
    await page.click("Set up the lock");
    await page.click("I understand the vault can be lost");
    await page.until(() => page.recoveryCode(), "the minted recovery code");
    const code = page.recoveryCode()!;
    await page.click("I saved it");
    await page.type("Recovery code", code);
    await page.submit("Check the saved code");
    await page.until(() => page.recoveryCode(), "the replacement contact code");
  } finally {
    fastClock.mock.restore();
  }
  const serverSeconds = Math.floor(new Date().getTime() / 1000);
  assert.equal(api.state.proofIssueTimes.length, 2);
  for (const iat of api.state.proofIssueTimes) assert.ok(iat <= serverSeconds + 60, String(iat));
});

it("enrols a password unlock end to end, unlocks with it, and refuses removal of the last unlock method", async () => {
  const page = await home();
  await page.until(() => page.button("Set up the lock"), "the setup button");
  page.button("Set up the lock")!.focus();
  await page.click("Set up the lock");
  await page.click("I understand the vault can be lost");
  await page.until(() => page.recoveryCode(), "the minted recovery code");
  const code = page.recoveryCode()!;
  await page.tapOutside();
  assert.equal(page.recoveryCode(), code, "a tap outside does not lose the code");
  assert.equal(api.state.ceremonyPublicKey !== null, true);

  await page.click("I saved it");
  await page.type("Recovery code", code);
  await page.submit("Check the saved code");
  await page.until(() => page.recoveryCode(), "the replacement contact code");
  assert.equal(
    api.state.wraps.some((wrap) => wrap.method === "recovery_code"),
    true
  );
  const contactCode = page.recoveryCode()!;
  await page.click("I saved the new code");
  await page.type("Type the new contact code", contactCode);
  await page.submit("Check the saved code");
  await page.until(() => page.button("Use an unlock password"), "the method choice");
  await page.tapOutside();
  assert.ok(page.button("Use an unlock password"), "nor the setup after it, whose codes are saved");
  assert.equal(
    api.state.wraps.some((wrap) => wrap.method === "contact_code"),
    true
  );
  assert.equal(
    api.state.activeCodeKeys.some((key) => key.kind === "contact" && key.version === 3),
    true
  );

  await page.click("Use an unlock password");
  await page.tapOutside();
  await page.type("Unlock password", PASSWORD);
  await page.type("Type it again", PASSWORD);
  await page.submit("Set the password");
  await page.until(() => page.text().includes("Before the lock turns on"), "the email check");
  assert.equal(
    api.state.wraps.some((wrap) => wrap.method === "password"),
    true
  );

  await page.tapOutside();
  await page.type("Email code", "123456");
  await page.submit("Turn on the lock");
  await page.until(() => page.text().includes("Tenant lock is on"), "the enabled state");
  assert.deepEqual(emailCodes, ["123456"]);
  assert.equal(api.state.enabled, true);

  page.button("Done")!.focus();
  await page.click("Done");
  await page.until(() => page.button("Unlock…"), "the locked section");
  await new Promise(requestAnimationFrame);
  assert.equal(document.activeElement?.tagName, "BUTTON");
  assert.ok(document.activeElement === page.button("Unlock…"));
  await page.click("Unlock…");
  await page.click("Use a password");
  await page.type("Unlock password", PASSWORD);
  await page.submit("Unlock");
  await page.until(
    () =>
      page
        .text()
        .includes(
          "The vault key is unwrapped in this browser only; the cell is not serving from it."
        ),
    "the unlocked state"
  );

  await page.click("Manage…");
  await page.until(() => page.text().includes("Unlock methods"), "the manage dialog");
  const passwordTitle = [...page.dom.window.document.querySelectorAll("span")].find(
    (element) => element.textContent === "Unlock password"
  );
  const remove = passwordTitle?.parentElement?.parentElement?.querySelector("button");
  assert.ok(remove, "the password wrap's Remove button");
  await act(async () => remove.click());
  await page.until(
    () =>
      page
        .text()
        .includes(
          "A locked vault needs at least one working unlock method. Add another before removing this one."
        ),
    "the last-method refusal"
  );
  assert.equal(
    api.state.wraps.some((wrap) => wrap.method === "password"),
    true
  );
});

function testPasskey(credentialId: string, name: string) {
  return {
    id: credentialId,
    credentialId,
    name,
    attachment: "platform",
    transports: ["internal"],
    aaguid: "00000000-0000-0000-0000-000000000000",
    backupEligible: false,
    backedUp: false,
    userVerified: true,
    prfEnabled: "yes",
    createdAt: "2026-12-12T12:00:00.000Z",
    lastUsedAt: null,
    status: { state: "active" },
  };
}

async function reachPasskeyChoice(page: Awaited<ReturnType<typeof home>>) {
  await page.until(() => page.button("Set up the lock"), "the setup button");
  await page.click("Set up the lock");
  await page.click("I understand the vault can be lost");
  await page.until(() => page.recoveryCode(), "the minted recovery code");
  const code = page.recoveryCode()!;
  await page.click("I saved it");
  await page.type("Recovery code", code);
  await page.submit("Check the saved code");
  await page.until(() => page.button("Use a PRF passkey"), "the method choice");
  await page.click("Use a PRF passkey");
}

it("shows the untested warning on an untested passkey and keeps it clickable", async () => {
  const passkey = testPasskey("dW50ZXN0ZWQ", "Laptop passkey");
  factorPasskeys = [passkey];
  enrolmentCandidates = [{ credentialId: passkey.credentialId, verdict: "untested" }];
  api.state.activeCodeKeys = [];
  const page = await home();
  await reachPasskeyChoice(page);
  await page.until(
    () => page.text().includes("Untested with this browser. Your recovery code is the backup."),
    "the untested warning"
  );
  const choice = page.button("Laptop passkey") as HTMLButtonElement | undefined;
  assert.ok(choice, "the passkey choice");
  assert.equal(choice.disabled, false);
});

it("disables a denied passkey and shows its reason", async () => {
  const passkey = testPasskey("ZGVuaWVk", "Phone passkey");
  factorPasskeys = [passkey];
  enrolmentCandidates = [
    {
      credentialId: passkey.credentialId,
      verdict: "denied",
      reason: "This passkey is on another device. Add it there or use a security key.",
    },
  ];
  api.state.activeCodeKeys = [];
  const page = await home();
  await reachPasskeyChoice(page);
  await page.until(
    () =>
      page
        .text()
        .includes("This passkey is on another device. Add it there or use a security key."),
    "the denied reason"
  );
  const choice = page.button("Phone passkey") as HTMLButtonElement | undefined;
  assert.ok(choice, "the passkey choice");
  assert.equal(choice.disabled, true);
});
