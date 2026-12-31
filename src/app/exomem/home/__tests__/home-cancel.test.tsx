import assert from "node:assert/strict";
import { before, beforeEach, it, mock } from "node:test";
import { act } from "react";
import { lockCopy } from "../../_lock/copy";
import { FACTORS, home, LAPTOP, NONE } from "./home-fixture";

const lock = "/api/exomem/cloud/lock";
const factors = "/api/evermatter/access/factors";
const email = "/api/evermatter/account/email-change";
const app = {
  id: "app",
  state: "active",
  createdAt: LAPTOP.createdAt,
  confirmedAt: LAPTOP.createdAt,
};
const status = {
  enabled: true,
  cellId: "abcdefghijklmn23",
  rootKeyVersion: 1,
  activeCodeKeys: [],
  nextCodeKeyVersion: 2,
  wraps: [{ method: "recovery_code", wrapId: "wrap" }],
  passwordFloorGuesses: 100,
};
const replacement = { kind: "recovery", version: 2, publicKey: "ab".repeat(32) };
const success = (data = {}) => Response.json({ success: true, ...data });

// Pause the local work independently of the server replies.
let prepare: ReturnType<typeof Promise.withResolvers<void>>;
let sign: ReturnType<typeof Promise.withResolvers<void>>;
let preparing: boolean;
let signing: boolean;
async function signed() {
  signing = true;
  await sign.promise;
  return { signature: "signed" };
}
before(() => {
  // Keep the recipient derivation in the same turn as the email reply.
  mock.module("age-encryption", { namedExports: { identityToRecipient: async () => "recipient" } });
  mock.module("../../_lock/ceremony.ts", {
    namedExports: {
      serverSeconds: Date.now,
      signCeremonyProof: signed,
      signChosenCeremonyProof: signed,
    },
  });
  mock.module("../../_lock/codes.ts", {
    namedExports: {
      openCodeWrap: async () => new Uint8Array(32),
      mintCodeWrap: async () => ({ code: "code", wrap: "wrap", codeKey: replacement }),
      codeFileText: () => "code",
      savedCodeMatches: async () => {
        preparing = true;
        await prepare.promise;
        return true;
      },
    },
  });
  mock.module("../../_lock/password.ts", {
    namedExports: {
      passwordStrength: () => ({ acceptable: true }),
      enrolPassword: async () => {
        preparing = true;
        await prepare.promise;
        return { wrap: "wrap" };
      },
    },
  });
  mock.module("../../_lock/passkey-prf.ts", {
    namedExports: {
      enrolPasskeyWrap: async () => {
        preparing = true;
        await prepare.promise;
        return { ok: true, value: { wrap: "wrap" } };
      },
    },
  });
});
beforeEach(() => {
  prepare = Promise.withResolvers<void>();
  sign = Promise.withResolvers<void>();
  preparing = signing = false;
});

async function open(initialStatus: Record<string, unknown> = status) {
  const pending = new Map<string, PromiseWithResolvers<Response>>();
  const posts: string[] = [];
  const page = await home(
    NONE,
    { status: initialStatus, codeWrap: { rootKeyVersion: 1 } },
    {
      ...FACTORS,
      factorsOn: true,
      passkeysOffered: true,
      lockOn: true,
      card: {
        ...FACTORS.card,
        passkeys: [LAPTOP],
        codeKeys: [{ kind: "recovery", version: 1, id: "key", createdAt: LAPTOP.createdAt }],
      },
    },
    undefined,
    {
      intercept(path, init) {
        if (init?.method === "POST") posts.push(path);
        const reply = pending.get(path);
        if (reply) {
          init?.signal?.addEventListener("abort", () => reply.reject(init.signal?.reason));
          return reply.promise;
        }
        if (path === lock + "/unlock/passkey/options")
          return Promise.resolve(success({ candidates: [] }));
        if (path === factors + "/app")
          return Promise.resolve(
            success({
              authenticatorId: "app",
              uri: "otpauth://totp/test?secret=ABCDEFGH",
              secretText: "ABCDEFGH",
            })
          );
        if (
          path === lock + "/ceremony-key" ||
          path === factors + "/email-check" ||
          path === factors + "/email-check/pass" ||
          path === lock + "/enable" ||
          path === lock + "/challenge" ||
          path.startsWith(lock + "/wraps") ||
          path === factors + "/app/confirm"
        )
          return Promise.resolve(success({ wrapId: "wrap" }));
      },
    }
  );
  async function unlock() {
    await page.click(lockCopy.useRecoveryCode);
    await page.type(lockCopy.codeUnlockLabel, "code");
    await page.submit(lockCopy.unlockAction);
  }
  function pause(path: string) {
    const reply = Promise.withResolvers<Response>();
    pending.set(path, reply);
    return async (result: Response | Error = success(status)) => {
      pending.delete(path);
      await act(async () => {
        if (result instanceof Error) reply.reject(result);
        else reply.resolve(result);
      });
    };
  }
  return { ...page, unlock, pause, posts };
}

async function escape() {
  const dialog = document.querySelector("dialog[open]");
  assert.ok(dialog);
  await act(async () => {
    dialog.dispatchEvent(new window.Event("cancel", { cancelable: true }));
  });
}

async function enterCode() {
  const input = document.querySelector<HTMLInputElement>(
    'dialog[open] input[name="authenticator-code"]'
  );
  assert.ok(input);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, "123456");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

type Page = Awaited<ReturnType<typeof open>>;
async function manage(page: Page, method: string) {
  await page.click(lockCopy.unlock);
  await page.unlock();
  await page.click(lockCopy.manage);
  if (method === "remove") {
    const remove = [...document.querySelectorAll<HTMLButtonElement>("dialog[open] button")].find(
      (button) => button.textContent === lockCopy.remove
    );
    assert.ok(remove);
    await act(async () => remove.click());
  } else if (method === "password") {
    await page.click(lockCopy.addPassword);
    await page.type(lockCopy.passwordLabel, "password");
    await page.type(lockCopy.passwordAgainLabel, "password");
    await page.submit(lockCopy.passwordSet);
  } else if (method === "passkey") {
    await page.click(lockCopy.addPasskey);
    const choice = () =>
      [...document.querySelectorAll<HTMLButtonElement>("dialog[open] button")].find((button) =>
        button.textContent?.startsWith(LAPTOP.name)
      );
    await page.until(choice, "the passkey");
    await act(async () => choice()!.click());
  } else {
    await page.click(lockCopy.replaceRecovery);
    await page.click(lockCopy.codeSavedContinue);
    await page.type(lockCopy.codeReplaceConfirm("recovery"), "code");
    await page.submit(lockCopy.confirm);
  }
}

for (const method of ["password", "passkey", "code", "remove"]) {
  for (const stage of ["preparation", "challenge", "signature", "sent"]) {
    if (method === "remove" && stage === "preparation") continue;
    const outcome = stage === "sent" ? "waits for the reply" : "sends no change";
    it(`closing Manage ${method} during ${stage} ${outcome}`, async () => {
      const page = await open();
      const request = lock + (method === "remove" ? "/wraps/remove" : "/wraps");
      const challenge = lock + "/challenge";
      const answer = page.pause(stage === "sent" ? request : challenge);
      if (stage !== "preparation") prepare.resolve();
      if (stage !== "signature") sign.resolve();
      if (stage === "signature") await answer();
      await manage(page, method);
      await page.until(
        () =>
          stage === "preparation"
            ? preparing
            : stage === "signature"
              ? signing
              : page.posts.includes(stage === "sent" ? request : challenge),
        stage
      );
      if (method !== "remove" && stage !== "challenge") await page.click(lockCopy.back);
      else await escape();
      if (stage === "sent") {
        assert.ok(document.querySelector("dialog[open]"));
        assert.ok(
          !page.button(method === "code" ? lockCopy.codeSavedContinue : lockCopy.addPassword) ||
            method === "remove"
        );
      }
      await act(async () => {
        prepare.resolve();
        sign.resolve();
      });
      if (stage !== "signature") await answer();
      assert.equal(page.posts.filter((path) => path === request).length, stage === "sent" ? 1 : 0);
      if (stage === "preparation") assert.ok(!page.posts.includes(challenge));
    });
  }
}

const oldCode = { kind: "recovery", version: 1, publicKey: "ef".repeat(32) };
const otherCode = { ...replacement, publicKey: "cd".repeat(32) };
// What the reread shows after the reply is lost, and what the list then says; null is no message.
for (const [method, outcome, change, message] of [
  ["password", "is unchanged", {}, lockCopy.notSavedYet],
  ["passkey", "is unchanged", {}, lockCopy.notSavedYet],
  ["remove", "is unchanged", {}, lockCopy.notSavedYet],
  ["remove", "has the change", { wraps: [] }, null],
  ["code", "has the change", { activeCodeKeys: [replacement] }, null],
  ["code", "is unchanged", {}, lockCopy.newCodeNotConfirmed],
  ["code", "has another new code", { activeCodeKeys: [otherCode] }, lockCopy.newCodeNotConfirmed],
  ["code", "can’t be read", null, lockCopy.lostReply],
] as const) {
  it(`a lost Manage ${method} reply returns to the list when the lock ${outcome}`, async () => {
    const request = lock + (method === "remove" ? "/wraps/remove" : "/wraps");
    const before = { ...status, activeCodeKeys: [oldCode] };
    const page = await open(before);
    const answer = page.pause(request);
    prepare.resolve();
    sign.resolve();
    await manage(page, method);
    assert.ok(page.posts.includes(request));
    const reread = page.pause(lock);
    await answer(new TypeError("lost reply"));
    assert.ok(page.requests.slice(page.requests.indexOf(request)).includes(lock));
    assert.ok(!page.button(lockCopy.confirm));
    await reread(change ? success({ ...before, ...change }) : Response.json({}, { status: 503 }));
    assert.ok(page.button(lockCopy.replaceRecovery));
    for (const text of [
      lockCopy.lostReply,
      lockCopy.failed,
      lockCopy.notSavedYet,
      lockCopy.newCodeNotConfirmed,
    ])
      assert.equal(page.text().includes(text), text === message, text);
    assert.equal(page.posts.filter((path) => path === request).length, 1);
  });
}

// Catches a refusal of the browser's own second copy shown as a failure of the finished change.
for (const [method, change] of [
  ["password", { wraps: [...status.wraps, { method: "password", wrapId: "new" }] }],
  ["remove", { wraps: [] }],
  ["code", { activeCodeKeys: [replacement] }],
] as const)
  for (const saved of [true, false])
    it(`a used-up proof for Manage ${method} asks the lock, which ${saved ? "has" : "lacks"} the change`, async () => {
      const request = lock + (method === "remove" ? "/wraps/remove" : "/wraps");
      const before = { ...status, activeCodeKeys: [oldCode] };
      const page = await open(before);
      const answer = page.pause(request);
      prepare.resolve();
      sign.resolve();
      await manage(page, method);
      const reread = page.pause(lock);
      await answer(
        Response.json(
          { success: false, error: { code: "CEREMONY_PROOF_REFUSED", message: "used" } },
          { status: 403 }
        )
      );
      await reread(success({ ...before, ...(saved ? change : {}) }));
      assert.ok(page.button(lockCopy.replaceRecovery));
      assert.equal(page.text().includes(lockCopy.proofRefused), !saved);
    });

async function finalStep() {
  const page = await open({ ...status, enabled: false, wraps: [] });
  prepare.resolve();
  sign.resolve();
  await page.click(lockCopy.start);
  await page.click(lockCopy.acknowledge);
  await page.click(lockCopy.saved);
  await page.type(lockCopy.codeLabel, "code");
  await page.submit(lockCopy.confirm);
  await page.click(lockCopy.passwordMethod + lockCopy.passwordDetail);
  await page.type(lockCopy.passwordLabel, "password");
  await page.type(lockCopy.passwordAgainLabel, "password");
  await page.submit(lockCopy.passwordSet);
  await page.type(lockCopy.emailLabel, "123456");
  return page;
}

it("Escape during the final email check stops the lock challenge and enable request", async () => {
  const page = await finalStep();
  const check = factors + "/email-check/pass";
  const answer = page.pause(check);
  await page.submit(lockCopy.emailCheck);
  assert.ok(page.posts.includes(check));
  await escape();
  await answer();
  assert.deepEqual(page.posts.slice(page.posts.indexOf(check) + 1), []);
});

it("Cancel during the final signature stops the lock before it turns on", async () => {
  const page = await finalStep();
  sign = Promise.withResolvers<void>();
  signing = false;
  await page.submit(lockCopy.emailCheck);
  assert.ok(signing);
  await page.click(lockCopy.cancel);
  await act(async () => sign.resolve());
  assert.ok(!page.posts.includes(lock + "/enable"));
  assert.ok(!document.querySelector("dialog[open]"));
});

it("Escape waits for a sent enable request but a timeout releases the dialog", async (t) => {
  const page = await finalStep();
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) =>
    ms === 20_000 ? deadline.signal : new AbortController().signal
  );
  page.pause(lock + "/enable");
  await page.submit(lockCopy.emailCheck);
  assert.ok(page.posts.includes(lock + "/enable"));
  await escape();
  assert.ok(document.querySelector("dialog[open]"));
  page.pause(lock);
  await act(async () => deadline.abort(new DOMException("Timed out", "TimeoutError")));
  assert.ok(page.text().includes(lockCopy.lostReply));
  await escape();
  assert.ok(!document.querySelector("dialog[open]"));
});

for (const read of ["finishes setup", "fails"]) {
  it(`a lost enable reply rereads the lock, also when the dialog closes: the read ${read}`, async () => {
    const page = await finalStep();
    const answer = page.pause(lock + "/enable");
    await page.submit(lockCopy.emailCheck);
    assert.ok(page.posts.includes(lock + "/enable"));
    const reread = page.pause(lock);
    await answer(new TypeError("lost reply"));
    assert.ok(page.text().includes(lockCopy.lostReply));
    if (read === "finishes setup") {
      await reread(success({ ...status, activeCodeKeys: [replacement], wait: null }));
      assert.ok(
        document.querySelector("dialog[open]")!.textContent!.includes(lockCopy.enabledBody)
      );
      return;
    }
    await reread(Response.json({}, { status: 503 }));
    assert.ok(document.querySelector("dialog[open]")!.textContent!.includes(lockCopy.lostReply));
    const onClose = page.pause(lock);
    await escape();
    await onClose(success({ ...status, wait: null }));
    assert.ok(page.button(lockCopy.unlock));
    assert.ok(!page.button(lockCopy.start));
  });
}

for (const [shows, read, message] of [
  ["it on with this window's codes", { activeCodeKeys: [replacement] }, lockCopy.enabledBody],
  ["it on with other codes", { activeCodeKeys: [otherCode] }, lockCopy.lockFromElsewhere],
  ["it off", { enabled: false }, lockCopy.lockNotOnYet],
  [
    "another account's lock",
    { cellId: "zyxwvutsrqponm23", activeCodeKeys: [replacement] },
    lockCopy.lostReply,
  ],
] as const) {
  it(`after a server fault, enabling the lock says what the reread shows: ${shows}`, async () => {
    const page = await finalStep();
    const answer = page.pause(lock + "/enable");
    await page.submit(lockCopy.emailCheck);
    const reread = page.pause(lock);
    await answer(Response.json({ error: { code: "INTERNAL_ERROR" } }, { status: 500 }));
    await reread(success({ ...status, ...read, wait: null }));
    const shown = document.querySelector("dialog[open]")?.textContent ?? "";
    for (const text of [
      lockCopy.enabledBody,
      lockCopy.lockFromElsewhere,
      lockCopy.lockNotOnYet,
      lockCopy.lostReply,
      lockCopy.failed,
    ])
      assert.equal(shown.includes(text), text === message, text);
  });
}

it("a retry of enabling the lock does not send the spent email code again", async () => {
  const page = await finalStep();
  const answer = page.pause(lock + "/enable");
  await page.submit(lockCopy.emailCheck);
  const reread = page.pause(lock);
  await answer(Response.json({ error: { code: "INTERNAL_ERROR" } }, { status: 500 }));
  await reread(success({ ...status, enabled: false, wait: null }));
  await page.submit(lockCopy.emailCheck);
  const sent = (path: string) => page.posts.filter((post) => post === path).length;
  assert.equal(sent(lock + "/enable"), 2);
  assert.equal(sent(factors + "/email-check/pass"), 1);
});

for (const stage of ["status", "signature", "sent"]) {
  const outcome = stage === "sent" ? "waits for the reply" : "sends no confirmation";
  it(`closing app enrolment during ${stage} ${outcome}`, async () => {
    const page = await open();
    const add = () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Add an authenticator app"]');
    await page.until(add, "add app");
    await act(async () => add()!.click());
    await page.unlock();
    await page.until(
      () => document.querySelector('input[name="authenticator-code"]'),
      "the app code"
    );
    const confirm = factors + "/app/confirm";
    const answer = page.pause(stage === "sent" ? confirm : lock);
    if (stage !== "signature") sign.resolve();
    if (stage === "signature") await answer();
    const before = page.requests.length;
    await enterCode();
    await page.until(
      () =>
        stage === "status"
          ? page.requests.slice(before).includes(lock)
          : stage === "signature"
            ? signing
            : page.posts.includes(confirm),
      stage
    );
    await escape();
    assert.equal(!!document.querySelector("dialog[open]"), stage === "sent");
    if (stage !== "signature") await answer();
    await act(async () => sign.resolve());
    assert.equal(page.posts.filter((path) => path === confirm).length, stage === "sent" ? 1 : 0);
  });
}

for (const reset of [true, false]) {
  it(`a closed factor check cannot ${reset ? "allow a reset" : "send email change links"}`, async () => {
    const answer = Promise.withResolvers<Response>();
    const check = factors + "/check/app";
    const action = reset ? factors + "/reset/allow" : email;
    let sends = 0;
    const date = new Date().toISOString();
    const page = await home(
      NONE,
      undefined,
      {
        ...FACTORS,
        factorsOn: true,
        resetAvailable: true,
        card: {
          ...FACTORS.card,
          authenticatorApp: app,
          reset: reset
            ? {
                state: "cancelled",
                blockedUntil: date,
                requestedAt: date,
                endedAt: date,
                cancelReason: "factor_check",
              }
            : null,
        },
      },
      undefined,
      {
        intercept(path, init) {
          if (path === check) return answer.promise;
          if (path !== action || init?.method !== "POST") return;
          sends++;
          return Promise.resolve(
            !reset && sends === 1
              ? Response.json(
                  { success: false, error: { code: "FACTOR_CHECK_REQUIRED", message: "check" } },
                  { status: 403 }
                )
              : success()
          );
        },
      }
    );
    if (reset) await page.click("Allow a reset again");
    else {
      await page.click("Change…");
      await page.type("New email", "new@example.test");
      await page.submit("Send the links");
    }
    await enterCode();
    assert.ok(page.requests.includes(check));
    await escape();
    if (!reset) await escape();
    await act(async () => answer.resolve(success()));
    assert.equal(sends, reset ? 0 : 1);
  });
}
