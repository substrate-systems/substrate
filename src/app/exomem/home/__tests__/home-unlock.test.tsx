import assert from "node:assert/strict";
import { before, beforeEach, it, mock } from "node:test";
import { act } from "react";
import { cardCopy } from "../../_factors/copy";
import { lockCopy } from "../../_lock/copy";
import { FACTORS, LAPTOP, NONE, home, nextFrame, openDialog } from "./home-fixture";

// Pause the browser at each boundary. The export and wait suites verify the real signatures.
const root = new Uint8Array(32);
let signature: Promise<void> | undefined;
let signatures: string[];
let passkey: Promise<void> | undefined;
before(() => {
  // The frame of the deletion page.
  mock.module("../../landing/base.module.css", { defaultExport: {} });
  mock.module("../../landing/Header.module.css", { defaultExport: {} });
  for (const name of ["FlowField", "PairedTiles"])
    mock.module(`../../../../components/exomem/${name}`, { namedExports: { [name]: () => null } });
  mock.module("../../_lock/ceremony.ts", {
    namedExports: {
      signChosenCeremonyProof: async ({ operation }: { operation: string }) => {
        signatures.push(operation);
        await signature;
        return { signature: "signed" };
      },
    },
  });
  mock.module("../../_lock/codes.ts", { namedExports: { openCodeWrap: async () => root } });
  mock.module("../../_lock/password.ts", {
    namedExports: {
      preparePasswordUnlock: async () => ({ signature: "checked", open: async () => root }),
    },
  });
  mock.module("../../_lock/passkey-prf.ts", {
    namedExports: {
      unlockPasskeyWrap: async () => {
        await passkey;
        return { ok: true, value: { root, rootKeyVersion: 1 } };
      },
    },
  });
});
beforeEach(() => {
  signatures = [];
  signature = undefined;
  passkey = undefined;
});

const LOCK = "/api/exomem/cloud/lock";
const CODE = LOCK + "/unlock/code";
const PASSWORD = LOCK + "/unlock/password";
const REMOVE = "/api/evermatter/access/factors/passkeys/" + LAPTOP.id;
const DELETE = "/api/evermatter/deletion/confirm";
const EXPORT = "/api/evermatter/cloud/exports";
const CANCEL = LOCK + "/wait/cancel";
const wrap = () => Response.json({ success: true, rootKeyVersion: 1 });
type Action = "delete" | "remove" | "export" | "wait" | "unlock";
async function openGate(
  action: Action,
  app = false,
  waiting = action === "wait",
  intercept?: (path: string, init?: RequestInit) => Promise<Response> | undefined
) {
  const status = {
    cellId: "abcdefghijklmn23",
    enabled: true,
    rootKeyVersion: 1,
    wraps: ["password", "recovery_code", "prf_passkey"].map((method) => ({ method })),
    totpRequired: app,
    waitHours: 168,
    wait: waiting
      ? {
          operation: "export",
          state: "waiting",
          requestedAt: "2026-01-01",
          dueAt: "2026-01-08",
          closesAt: "2026-01-15",
        }
      : null,
  };
  const DeleteClient =
    action === "delete" ? (await import("../../delete/delete-client")).default : null;
  const pending = new Map<string, Promise<Response>>();
  const page = await home(
    NONE,
    { status, codeWrap: { rootKeyVersion: 1 } },
    {
      ...FACTORS,
      card: { ...FACTORS.card, passkeys: [LAPTOP] },
      factorsOn: true,
      passkeysOffered: true,
      lockOn: true,
    },
    undefined,
    {
      standalone: DeleteClient
        ? { page: <DeleteClient />, url: "https://app.example.test/exomem/delete#token" }
        : undefined,
      intercept(path, init) {
        const response = intercept?.(path, init);
        if (response) return response;
        if (path === PASSWORD + "/challenge" && !pending.has(path))
          return Promise.resolve(Response.json({ success: true, challenge: "challenge" }));
        if (path === PASSWORD && !pending.has(path)) return Promise.resolve(wrap());
        return pending.get(path);
      },
    }
  );
  const pause = (path: string) => {
    const reply = Promise.withResolvers<Response>();
    pending.set(path, reply.promise);
    return async (response: Response) => {
      pending.delete(path);
      await act(async () => reply.resolve(response));
    };
  };
  const escape = async () => {
    const dialog = openDialog();
    assert.ok(dialog);
    await act(async () => {
      dialog.dispatchEvent(new window.Event("cancel", { cancelable: true }));
    });
  };
  async function cancel() {
    const button = [...document.querySelectorAll<HTMLButtonElement>("dialog[open] button")].find(
      (button) => button.textContent === "Cancel"
    );
    assert.ok(button);
    await act(async () => button.click());
  }
  async function remove() {
    await page.showSection(cardCopy.title);
    await page.click("Remove");
    const confirm = [...document.querySelectorAll<HTMLButtonElement>("dialog[open] button")].find(
      (button) => button.textContent === "Remove"
    );
    assert.ok(confirm);
    await act(async () => confirm.click());
  }
  async function unlock() {
    await page.click(lockCopy.useRecoveryCode);
    await page.type(lockCopy.codeUnlockLabel, "code");
    if (app) await page.type("Authenticator app code", "111111");
    await page.submit(lockCopy.unlockAction);
  }
  const showLock = () => page.showSection(lockCopy.sectionTitle);
  if (action === "delete") await page.click(lockCopy.gateAction.delete);
  else {
    await showLock();
    await page.until(() => page.button(waiting ? lockCopy.cancelWait : "Unlock…"), "the lock");
    if (action === "unlock") page.button(lockCopy.unlock)!.focus();
    if (action === "export") await page.click("Close");
    if (action === "remove") await remove();
    else
      await page.click(
        action === "export" ? "Export" : action === "wait" ? lockCopy.cancelWait : "Unlock…"
      );
  }
  await page.until(() => page.button(lockCopy.useRecoveryCode), "the unlock choices");
  /** The lock's own section says whether this tab holds the key. */
  async function holdsNoKey() {
    if (action !== "delete") await showLock();
    assert.ok(!page.text().includes(lockCopy.unlockedBody));
  }
  return { ...page, pause, escape, cancel, unlock, remove, showLock, holdsNoKey, status };
}

const requests = { delete: DELETE, remove: REMOVE, export: EXPORT, wait: CANCEL };
for (const action of ["remove", "export", "delete", "wait"] as const) {
  const request = requests[action];
  it(`Escape before the unlock answer stops ${action} and keeps no key`, async () => {
    const page = await openGate(action);
    const answer = page.pause(CODE);
    await page.unlock();
    assert.ok(page.requests.includes(CODE));
    await page.escape();
    await answer(wrap());
    assert.ok(!page.requests.includes(request));
    assert.deepEqual(signatures, []);
    if (action === "remove") assert.match(page.text(), /Nothing was removed/);
    await page.holdsNoKey();
  });

  it(`Escape during signing stops ${action} and keeps no new key`, async () => {
    const page = await openGate(action);
    const proof = Promise.withResolvers<void>();
    signature = proof.promise;
    await page.unlock();
    await page.until(() => signatures.length, "signing");
    await page.escape();
    await act(async () => proof.resolve());
    assert.ok(!page.requests.includes(request));
    await page.holdsNoKey();
  });

  it(`Escape after sending ${action} waits for the result of the single request`, async () => {
    const page = await openGate(action);
    const answer = page.pause(request);
    await page.unlock();
    await page.until(() => page.requests.includes(request), "the request");
    await page.escape();
    assert.ok(openDialog());
    assert.doesNotMatch(page.text(), /Nothing was removed/);
    if (action === "export") {
      await answer(
        Response.json(
          { success: false, error: { code: "REQUEST_FAILED", message: "failed" } },
          { status: 503 }
        )
      );
      assert.match(page.text(), /That didn’t finish/);
      await page.escape();
    } else {
      await answer(Response.json({ success: true, cancelled: true }));
      if (action === "wait") assert.match(page.text(), /Request cancelled/);
      if (action === "delete") assert.match(page.text(), /Deletion is in progress/);
    }
    assert.ok(!openDialog());
    assert.equal(page.requests.filter((path) => path === request).length, 1);
  });
}

it("unlocking directly moves focus from Unlock to Manage", async (t) => {
  const page = await openGate("unlock");
  const frame = nextFrame(t);
  await page.unlock();
  await frame();
  assert.ok(!page.button(lockCopy.unlock));
  assert.equal(document.activeElement?.tagName, "BUTTON");
  assert.ok(document.activeElement === page.button(lockCopy.manage));
});

it("leaving the lock page during an unlock cannot fill Home’s shared key", async () => {
  const page = await openGate("unlock");
  const answer = page.pause(CODE);
  await page.unlock();
  await page.show(false);
  await answer(wrap());
  await page.show(true);
  await page.showLock();
  await page.until(
    () => page.button("Unlock…") || page.text().includes(lockCopy.unlockedBody),
    "the lock"
  );
  assert.ok(page.button("Unlock…"));
});

it("a late status read cannot remove a passkey after cancelling with a held key", async () => {
  const page = await openGate("unlock");
  await page.unlock();
  await page.until(() => page.text().includes(lockCopy.unlockedBody), "the held key");
  const answer = page.pause(LOCK);
  const reads = page.requests.length;
  await page.remove();
  await page.until(() => page.requests.slice(reads).includes(LOCK), "the removal status read");
  await page.escape();
  assert.match(page.text(), /Nothing was removed/);
  await answer(Response.json({ success: true, ...page.status }));
  assert.match(page.text(), /Nothing was removed/);
  assert.deepEqual(signatures, []);
  assert.ok(!page.requests.includes(REMOVE));
  await page.showLock();
  assert.ok(page.text().includes(lockCopy.unlockedBody));
});

it("cancelling the app code step discards a key unlocked only for removal", async () => {
  const page = await openGate("remove", true);
  await page.unlock();
  await page.until(
    () => document.querySelector("dialog[open] form button")?.textContent === "Remove",
    "the next code"
  );
  await page.cancel();
  assert.match(page.text(), /Nothing was removed/);
  assert.ok(!page.requests.includes(REMOVE));
  await page.showLock();
  assert.ok(page.button("Unlock…"));
});

it("Back lets the password finish once and ignores the earlier code answer", async () => {
  const page = await openGate("export");
  const first = page.pause(CODE);
  await page.unlock();
  await page.click(lockCopy.back);
  await page.click(lockCopy.usePassword);
  await page.type(lockCopy.passwordUnlockLabel, "password");
  const second = page.pause(PASSWORD);
  assert.ok(page.button(lockCopy.unlockAction));
  await page.submit(lockCopy.unlockAction);
  await first(wrap());
  assert.deepEqual(signatures, []);
  await second(wrap());
  await page.until(() => page.api.exportPosts.length, "the password export");
  assert.deepEqual(signatures, ["exportLockedCell"]);
  assert.equal(page.api.exportPosts.length, 1);
});

it("closing while a password challenge is away stops the password check", async () => {
  const page = await openGate("export");
  const answer = page.pause(PASSWORD + "/challenge");
  await page.click(lockCopy.usePassword);
  await page.type(lockCopy.passwordUnlockLabel, "password");
  await page.submit(lockCopy.unlockAction);
  await page.escape();
  await answer(Response.json({ success: true, challenge: "challenge" }));
  assert.ok(!page.requests.includes(PASSWORD));
  assert.ok(!page.requests.includes(EXPORT));
});

it("Cancel ignores a passkey answer that arrives after the dialog closes", async () => {
  const page = await openGate("remove");
  const answer = Promise.withResolvers<void>();
  passkey = answer.promise;
  await page.click(lockCopy.usePasskey);
  await page.cancel();
  await act(async () => answer.resolve());
  assert.deepEqual(signatures, []);
  assert.ok(!page.requests.includes(REMOVE));
  await page.showLock();
  assert.ok(page.button("Unlock…"));
});

it("Escape before a password answer keeps the vault locked", async () => {
  const page = await openGate("unlock");
  const answer = page.pause(PASSWORD);
  await page.click(lockCopy.usePassword);
  await page.type(lockCopy.passwordUnlockLabel, "password");
  await page.submit(lockCopy.unlockAction);
  assert.ok(page.requests.includes(PASSWORD));
  await page.escape();
  await answer(wrap());
  assert.ok(page.button("Unlock…"));
});

async function sendRemoval(page: Awaited<ReturnType<typeof openGate>>) {
  await page.unlock();
  await page.type("Authenticator app code", "222222");
  const form = document.querySelector("dialog[open] form")!;
  await act(async () => {
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
  await page.until(() => page.requests.includes(REMOVE), "the removal request");
}

it("Cancel after sending the app code waits for the removal answer", async () => {
  const page = await openGate("remove", true);
  const answer = page.pause(REMOVE);
  await sendRemoval(page);
  await page.cancel();
  assert.doesNotMatch(page.text(), /Nothing was removed/);
  await answer(Response.json({ success: true }));
  assert.ok(!openDialog());
  assert.equal(page.requests.filter((path) => path === REMOVE).length, 1);
});

for (const outcome of ["still present", "removed", "unreadable"]) {
  it(`a lost passkey removal reply checks the card before retry: ${outcome}`, async () => {
    const page = await openGate("remove", true);
    page.api.answerFactorDelete(() => {
      throw new TypeError("lost reply");
    });
    const factors = "/api/evermatter/access/factors";
    const reread = page.pause(factors);
    await sendRemoval(page);
    assert.ok(page.requests.slice(page.requests.indexOf(REMOVE)).includes(factors));
    assert.ok(!page.button("Try again"));
    await reread(
      outcome === "unreadable"
        ? new Response(null, { status: 503 })
        : Response.json({
            ...FACTORS,
            factorsOn: true,
            lockOn: true,
            card: { ...FACTORS.card, passkeys: outcome === "removed" ? [] : [LAPTOP] },
          })
    );
    if (outcome === "still present") {
      await page.click("Try again");
      await page.until(() => document.querySelector("dialog[open] form"), "the app code");
      await page.cancel();
    } else if (outcome === "removed") {
      assert.ok(!openDialog());
      assert.ok(!page.text().includes(LAPTOP.name));
    } else {
      assert.ok(page.text().includes(lockCopy.lostReply));
      assert.ok(!page.button("Try again"));
    }
    assert.doesNotMatch(page.text(), /Nothing was removed/);
    assert.equal(page.api.factorDeletes.length, 1);
  });
}

it("closing while a wait is being cancelled stops the subsequent removal", async () => {
  const page = await openGate("remove", false, true);
  const answer = page.pause(CANCEL);
  await page.unlock();
  await page.until(() => page.requests.includes(CANCEL), "the cancellation of the wait");
  await page.escape();
  assert.ok(openDialog());
  await answer(Response.json({ success: true, cancelled: true }));
  assert.ok(!page.requests.includes(REMOVE));
  assert.deepEqual(signatures, ["cancelLockWait"]);
  assert.match(page.text(), /Nothing was removed/);
  await page.holdsNoKey();
});

it("ending Home discards the export dialog and its unlocked key", async (t) => {
  let ended = false;
  const page = await openGate("export", true, false, (path) => {
    if (ended && path === "/api/evermatter/status")
      return Promise.resolve(
        Response.json({
          status: { state: "deletion_pending", code: "CLOSING", retryable: false },
          export: NONE,
        })
      );
  });
  await page.unlock();
  await page.until(() => page.button(lockCopy.gateAction.export), "the app code");
  ended = true;
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 40_000);
  await act(async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
  });
  await page.until(() => page.text().includes("Closing your"), "deletion");
  assert.ok(!openDialog());
  assert.ok(!page.requests.includes(EXPORT));
});

it("a native close while sending keeps the refusal visible and Cancel working", async () => {
  const page = await openGate("export", true);
  const answer = page.pause(EXPORT);
  await page.unlock();
  await page.type("Authenticator app code", "222222");
  await page.submit(lockCopy.gateAction.export);
  await page.until(() => page.requests.includes(EXPORT), "the export");
  await page.escape();
  const dialog = openDialog()!;
  await act(async () => {
    dialog.close();
    dialog.dispatchEvent(new window.Event("close"));
  });
  await answer(
    Response.json({ success: false, error: { code: "REQUEST_FAILED" } }, { status: 503 })
  );
  assert.match(openDialog()?.textContent ?? "", /That didn’t finish/);
  await page.cancel();
  assert.ok(!openDialog());
});

it("a passkey prompt leaves the running wait's details in view", async () => {
  const page = await openGate("export", false, true);
  const answer = Promise.withResolvers<void>();
  passkey = answer.promise;
  await page.click(lockCopy.usePasskey);
  assert.ok(openDialog()?.textContent?.includes(lockCopy.factCloses));
  await page.cancel();
  await act(async () => answer.resolve());
  assert.ok(!page.requests.includes(EXPORT));
});

it("limits the lock read to 20 seconds and the deletion request to 60 seconds", async (t) => {
  const limits = new Map<AbortSignal, number>();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const { signal } = new AbortController();
    limits.set(signal, ms);
    return signal;
  });
  const sent = new Map<string, number | undefined>();
  const page = await openGate("delete", false, false, (path, init) => {
    if (init?.signal) sent.set(path, limits.get(init.signal));
    if (path === DELETE) return Promise.resolve(Response.json({ success: true }));
  });
  await page.unlock();
  await page.until(() => page.requests.includes(DELETE), "the deletion request");
  assert.equal(sent.get(LOCK), 20_000);
  assert.equal(sent.get(DELETE), 60_000);
});

for (const [action, request] of [
  ["export", EXPORT],
  ["delete", DELETE],
  ["start", LOCK + "/wait"],
  ["wait", CANCEL],
] as const) {
  it(`a lost ${action} reply releases the dialog and rereads the outcome`, async (t) => {
    const deadlines = new Map<AbortSignal, AbortController>();
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      const controller = new AbortController();
      assert.ok(ms > 0);
      deadlines.set(controller.signal, controller);
      return controller.signal;
    });
    let signal: AbortSignal | undefined;
    const page = await openGate(
      action === "start" ? "export" : action,
      false,
      action === "wait",
      (path, init) => {
        if (path !== request) return;
        signal = init?.signal ?? undefined;
        return new Promise<Response>((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal?.reason));
        });
      }
    );
    if (action === "start") {
      await page.click(lockCopy.lostAll);
      await page.click(lockCopy.startWait);
    } else await page.unlock();
    await page.until(() => page.requests.includes(request), "the request");
    const status = action === "start" || action === "wait" ? LOCK : "/api/evermatter/status";
    const reread = page.pause(status);
    const count = page.requests.length;
    const timer = signal && deadlines.get(signal);
    assert.ok(timer, "the request needs a timeout");
    await act(async () => timer.abort(new DOMException("Timed out", "TimeoutError")));
    await page.until(
      () => page.requests.slice(count).includes(status),
      "a fresh read after the timeout"
    );
    assert.match(page.text(), /Can’t reach Evermatter/);
    assert.doesNotMatch(page.text(), /wasn’t cancelled|Nothing was waiting/);
    // The change can have succeeded even though its reply never arrived.
    if (action === "start") {
      await reread(
        Response.json({
          ...page.status,
          wait: {
            operation: "export",
            state: "waiting",
            requestedAt: "2026-01-01",
            dueAt: "2026-01-08",
            closesAt: "2026-01-15",
          },
        })
      );
      assert.ok(page.text().includes(lockCopy.waitStarted));
    } else {
      await page.escape();
      if (action === "delete") {
        await reread(Response.json({ error: { code: "EXOMEM_SESSION_INVALID" } }, { status: 401 }));
        assert.match(page.text(), /sign-in has ended/i);
        assert.match(page.text(), /deletion may have started/i);
        assert.match(page.text(), /we email you when it is finished/i);
        assert.ok(!document.querySelector('a[href$="/sign-in"]'), "a sign-in shows nothing");
        assert.doesNotMatch(page.text(), /Deletion is in progress|Keep my Evermatter/);
      } else if (action === "wait") {
        await reread(Response.json({ ...page.status, wait: null }));
        assert.ok(!page.button(lockCopy.cancelWait));
        assert.ok(page.button(lockCopy.unlock));
      } else {
        await reread(
          Response.json({
            status: { state: "ready", code: "CELL_READY", retryable: false },
            export: {
              ...NONE,
              state: "packing",
              export_id: "export",
              format: "age-v1",
              requested_at: "2026-01-01",
            },
          })
        );
        assert.ok(page.button("Preparing…"));
      }
    }
    if (action === "start") await page.escape();
    assert.ok(!openDialog());
    assert.equal(page.requests.filter((path) => path === request).length, 1);
  });
}

it("the locked card clears the lost cancellation warning when the status read succeeds", async () => {
  const cancel = Promise.withResolvers<Response>();
  const page = await openGate("wait", false, true, (path) =>
    path === CANCEL ? cancel.promise : undefined
  );
  await page.unlock();
  await page.until(() => page.requests.includes(CANCEL), "the cancellation");
  await page.escape();
  const reread = page.pause(LOCK);
  await act(async () => cancel.reject(new TypeError("offline")));
  assert.ok(!openDialog());
  assert.ok(page.text().includes(lockCopy.lostReply));
  await reread(Response.json({ ...page.status, wait: null }));
  assert.ok(!page.button(lockCopy.cancelWait));
  assert.ok(!page.text().includes(lockCopy.lostReply));
});

for (const place of ["dialog", "card"]) {
  it(`the ${place} says that the request wasn’t cancelled when it is still live after a lost reply`, async () => {
    const cancel = Promise.withResolvers<Response>();
    const page = await openGate("wait", false, true, (path) =>
      path === CANCEL ? cancel.promise : undefined
    );
    await page.unlock();
    await page.until(() => page.requests.includes(CANCEL), "the cancellation");
    if (place === "card") await page.escape();
    const reread = page.pause(LOCK);
    await act(async () => cancel.reject(new TypeError("offline")));
    assert.ok(page.text().includes(lockCopy.lostReply));
    await reread(Response.json(page.status));
    assert.equal(!!openDialog(), place === "dialog");
    assert.ok(page.text().includes(lockCopy.cancelFailed));
    assert.ok(!page.text().includes(lockCopy.lostReply));
  });
}

it("a retry after a lost deletion reply says that deletion may have started when the sign-in has ended", async () => {
  let sent = 0;
  const page = await openGate("delete", false, false, (path) => {
    if (path !== DELETE) return;
    sent += 1;
    return sent === 1
      ? Promise.reject(new TypeError("lost reply"))
      : Promise.resolve(
          Response.json({ error: { code: "EXOMEM_SESSION_INVALID" } }, { status: 401 })
        );
  });
  // The retry goes out while the reread is still away.
  page.pause("/api/evermatter/status");
  await page.unlock();
  await page.until(() => page.text().includes(lockCopy.lostReply), "the lost reply");
  const form = document.querySelector("dialog[open] form")!;
  await act(async () => {
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
  await page.until(() => !openDialog(), "the answer to the retry");
  assert.equal(sent, 2);
  assert.match(page.text(), /sign-in has ended/i);
  assert.match(page.text(), /deletion may have started/i);
});

// Catches a mistyped authenticator code that says that the sign-in has ended and the deletion begun.
it("a wrong authenticator code for a locked deletion keeps the dialog open to type it again", async () => {
  const page = await openGate("delete", false, false, (path) =>
    path === DELETE
      ? Promise.resolve(
          Response.json({ error: { code: "FACTOR_REFUSED", message: "wrong" } }, { status: 401 })
        )
      : undefined
  );
  await page.unlock();
  await page.until(() => page.text().includes(lockCopy.appCodeRefused), "the refusal");
  assert.ok(openDialog()?.querySelector("form"));
  assert.doesNotMatch(page.text(), /sign-in has ended|deletion may have started/i);
});
