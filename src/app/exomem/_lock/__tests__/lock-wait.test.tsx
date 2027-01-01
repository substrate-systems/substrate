import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import {
  NO_KEYS_SIDE_RECORDS,
  verifyCeremonyProof,
  type CeremonyArguments,
  type CeremonyProof,
} from "@/lib/exomem-hosted/ceremony-proof";
import type { ExomemSql } from "@/lib/exomem-hosted/db";
import { HostedBrowserError } from "@/lib/exomem-hosted/hosted-browser";
import { dayMonthTime } from "../../home/home-format";
import { mintCodeWrap } from "../codes";
import type { LockAppCodes, LockStatus, TenantLockWait } from "../lock-api";
import { base64url, ceremonyPublicKey, keyCheckValue, newRoot } from "../lock-format";
import type { LockedCellProof, LockedCellRefusal } from "../locked-cell";

const CELL = "abcdefghijklmn23";
const TENANT = "44444444-4444-4444-8444-444444444444";
const SESSION = "55555555-5555-4555-8555-555555555555";
const HOUR = 3_600_000;

// One locked cell per test: a real root, its ceremony key and a recovery-code wrap, so the
// unlock and the signature run the browser's own code and the server's own verification.
type Cell = Awaited<ReturnType<typeof lockedCell>>;
async function lockedCell() {
  const root = newRoot();
  const recovery = await mintCodeWrap({
    kind: "recovery",
    root,
    cellId: CELL,
    rootKeyVersion: 1,
    tenantId: TENANT,
    codeKeyVersion: 1,
  });
  const publicKey = Buffer.from(await ceremonyPublicKey(root, CELL, 1));
  const used = new Set<string>();
  // The challenge ledger's insert: the digest is the first value, and a reused one returns no row.
  const tx: ExomemSql = async (_strings, ...values) => {
    const digest = (values[0] as Buffer).toString("hex");
    if (used.has(digest)) return { rows: [] };
    used.add(digest);
    return { rows: [{ challenge_digest: values[0] }] };
  };
  const records = {
    ...NO_KEYS_SIDE_RECORDS,
    ceremonyPublicKey: async (_tx: ExomemSql, cell: string) => (cell === CELL ? publicKey : null),
  };
  return {
    recoveryCode: recovery.code,
    wrap: recovery.wrap,
    keyCheck: base64url(keyCheckValue(root, CELL, 1)),
    verify<O extends "cancelLockWait" | "exportLockedCell" | "deleteLockedCell">(
      op: O,
      args: CeremonyArguments[O],
      proof: CeremonyProof
    ) {
      return verifyCeremonyProof(tx, { op, args, sessionId: SESSION, cell: CELL, proof, records });
    },
  };
}

function lockedStatus(wait: TenantLockWait | null, waitHours: number | null = 168): LockStatus {
  return {
    cellId: CELL,
    tenantId: TENANT,
    ceremonyKeyRegistered: true,
    enabled: true,
    enabledAt: "2026-12-01T09:00:00.000Z",
    rootKeyVersion: 1,
    savedCodeConfirmed: true,
    totpRequired: false,
    totpLocked: false,
    nextCodeKeyVersion: 2,
    activeCodeKeys: [],
    passwordPausedUntil: null,
    passwordFloorGuesses: 1e10,
    sessionId: SESSION,
    serverNow: new Date().toISOString(),
    readAt: Date.now(),
    waitHours,
    wait,
    wraps: [
      {
        wrapId: "00000000-0000-4000-8000-000000000001",
        method: "recovery_code",
        createdAt: "2026-12-01T09:00:00.000Z",
      },
    ],
  };
}

function waitOf(operation: TenantLockWait["operation"], state: TenantLockWait["state"]) {
  return {
    waitId: "66666666-6666-4666-8666-666666666666",
    operation,
    state,
    requestedAt: "2026-12-03T08:15:00.000Z",
    dueAt: "2026-12-10T08:15:00.000Z",
    closesAt: "2026-12-17T08:15:00.000Z",
  } satisfies TenantLockWait;
}

let cell: Cell;
let reads: (() => Promise<LockStatus>)[];
let lockApi: {
  startLockWait: (input: { operation: string }) => Promise<TenantLockWait>;
  cancelLockWait: (input: { proof: CeremonyProof }) => Promise<{ cancelled: boolean }>;
  unlockCodeWrap: (input: { kind: string } & LockAppCodes) => Promise<unknown>;
};
let proofsAsked: string[];
let pendingCheck: Promise<void> | undefined;

before(() => {
  for (const path of [
    "../lock.module.css",
    "../../_factors/factors.module.css",
    "../../home/home.module.css",
    "../../../../components/exomem/CodeSlots.module.css",
    "../../../../components/exomem/phone.module.css",
    "../../../../components/exomem/Button.module.css",
    "../../../../components/exomem/Modal.module.css",
    "../../../../components/exomem/TextField.module.css",
    "../../../../components/exomem/Transitions.module.css",
  ])
    mock.module(path, { defaultExport: {} });
  mock.module("../../home/home-chrome.tsx", {
    namedExports: {
      Section: ({ title, children }: { title: string; children?: ReactNode }) =>
        createElement("section", null, createElement("h2", null, title), children),
    },
  });
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
  const unused = () => Promise.reject(new Error("not part of the wait"));
  mock.module("../lock-api.ts", {
    namedExports: {
      HOME_WAIT_OPERATIONS: ["export", "delete"],
      readLockStatus: () => {
        const next = reads.shift();
        assert.ok(next, "an unexpected lock status read");
        return next();
      },
      unlockCodeWrap: (input: { kind: string } & LockAppCodes) => lockApi.unlockCodeWrap(input),
      startLockWait: (input: { operation: string }) => lockApi.startLockWait(input),
      cancelLockWait: (input: { proof: CeremonyProof }) => lockApi.cancelLockWait(input),
      issueLockChallenge: unused,
      registerLockCeremonyKey: unused,
      enableTenantLock: unused,
      enrolLockWrap: unused,
      removeLockWrap: unused,
      passkeyEnrolmentCandidates: unused,
      passkeyLockOptions: unused,
      unlockWithPasskeyAssertion: unused,
      issuePasswordUnlockChallenge: unused,
      unlockWithPasswordCheck: unused,
    },
  });
  // Keep the proof dialog mounted for real. Its answer can arrive after Cancel.
  mock.module("../../_factors/factor-api.ts", {
    namedExports: {
      sendEmailCheck: async () => ({}),
      passEmailCheck: async () => {
        proofsAsked.push("mailbox");
        await pendingCheck;
      },
      checkApp: async () => {
        proofsAsked.push("factor_check");
        await pendingCheck;
      },
      readFactors: async () => ({ card: { passkeys: [], authenticatorApp: { state: "active" } } }),
      refusalCode: (error: unknown) => (error instanceof HostedBrowserError ? error.code : null),
    },
  });
});
after(() => mock.reset());
beforeEach(async () => {
  cell = await lockedCell();
  reads = [];
  proofsAsked = [];
  pendingCheck = undefined;
  lockApi = {
    startLockWait: () => assert.fail("no request starts in this test"),
    cancelLockWait: () => assert.fail("no request is cancelled in this test"),
    unlockCodeWrap: (input) => {
      assert.equal(input.kind, "recovery");
      return Promise.resolve(servedRecoveryWrap());
    },
  };
});

function servedRecoveryWrap() {
  return {
    wrapId: "00000000-0000-4000-8000-000000000001",
    wrap: cell.wrap,
    keyCheckValue: cell.keyCheck,
    rootKeyVersion: 1,
  };
}

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

async function mount(element: ReactElement) {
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
  const root: Root = createRoot(dom.window.document.getElementById("mount")!);
  await act(async () => root.render(element));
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
  // A fact row's value, read by its label, so a test checks what sits next to what.
  const fact = (label: string) =>
    [...dom.window.document.querySelectorAll("dt")].find((term) => term.textContent === label)
      ?.nextElementSibling?.textContent ?? null;
  const until = async (ready: () => unknown, what: string) => {
    for (let waited = 0; waited < 10_000; waited += 25) {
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
  async function check(name: string) {
    const input = document.querySelector<HTMLInputElement>(`dialog[open] input[name="${name}"]`);
    assert.ok(input);
    const setter = Object.getOwnPropertyDescriptor(
      dom.window.HTMLInputElement.prototype,
      "value"
    )!.set!;
    await act(async () => {
      setter.call(input, "123456");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(proofsAsked.length, 1);
  }
  return { root, text, button, fact, until, click, type, submit, check };
}

async function lockSection(props: { revision?: number; onNoticesStale?: () => void } = {}) {
  const { TenantLockHome } = await import("../lock-flow");
  const element = (revision: number) =>
    createElement(TenantLockHome, {
      enabled: true,
      email: "owner@example.com",
      onSignedOut: () => assert.fail("the session stays valid"),
      onNoticesStale: props.onNoticesStale,
      revision,
    });
  const page = await mount(element(props.revision ?? 0));
  return {
    ...page,
    rerender: (revision: number) => act(async () => page.root.render(element(revision))),
  };
}

it("shows a waiting request's server dates and cancels it with an unlock the server verifies", async () => {
  const wait = waitOf("export", "waiting");
  reads = [async () => lockedStatus(wait), async () => lockedStatus(null)];
  const cancels: CeremonyProof[] = [];
  lockApi.cancelLockWait = async ({ proof }) => {
    await cell.verify("cancelLockWait", {}, proof);
    cancels.push(proof);
    return { cancelled: true };
  };
  const page = await lockSection();
  await page.until(() => page.fact("Request"), "the request card");
  assert.equal(page.fact("Request"), "Export the vault");
  assert.equal(page.fact("State"), "Waiting");
  assert.equal(page.fact("Asked"), dayMonthTime(wait.requestedAt));
  assert.equal(page.fact("Can run from"), dayMonthTime(wait.dueAt));
  assert.equal(page.fact("Closes"), dayMonthTime(wait.closesAt));
  assert.equal(page.fact("Use it from"), null, "a waiting request has nowhere to be used yet");

  await page.click("Cancel the request");
  await page.until(() => page.text().includes("Unlock to cancel the request"), "the unlock");
  assert.equal(page.button("I lost every unlock method"), undefined, "one request at a time");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.submit("Unlock");
  await page.until(() => page.text().includes("Request cancelled."), "the cancel note");
  assert.equal(cancels.length, 1);
  assert.equal(page.fact("Request"), null, "the reread status has no request");
});

it("closes the unlock's method list on Cancel and leaves the request waiting", async () => {
  reads = [async () => lockedStatus(waitOf("export", "waiting"))];
  lockApi.cancelLockWait = async () => assert.fail("Cancel sends nothing");
  const page = await lockSection();
  await page.click("Cancel the request");
  await page.until(() => page.text().includes("Unlock to cancel the request"), "the unlock");
  await page.click("Cancel");
  await page.until(
    () => !page.text().includes("Unlock to cancel the request"),
    "the dialog closed"
  );
  assert.equal(page.fact("State"), "Waiting");
});

it("signs the cancel on the server's clock when the device runs two minutes fast", async () => {
  // The server's verification below reads `new Date()`, which keeps the real time.
  const realNow = Date.now;
  const fastClock = mock.method(Date, "now", () => realNow.call(Date) + 120_000);
  try {
    reads = [async () => lockedStatus(waitOf("export", "waiting")), async () => lockedStatus(null)];
    lockApi.cancelLockWait = async ({ proof }) => {
      await cell.verify("cancelLockWait", {}, proof);
      return { cancelled: true };
    };
    const page = await lockSection();
    await page.click("Cancel the request");
    await page.click("Use the recovery code");
    await page.type("Recovery or contact code", cell.recoveryCode);
    await page.submit("Unlock");
    await page.until(() => page.text().includes("Request cancelled."), "the cancel note");
  } finally {
    fastClock.mock.restore();
  }
});

it("says nothing was waiting when the request ran before the cancel, and rereads the notices", async () => {
  // Home read a matured request; by the cancel, someone holding the session had used it.
  reads = [async () => lockedStatus(waitOf("export", "matured")), async () => lockedStatus(null)];
  lockApi.cancelLockWait = async ({ proof }) => {
    await cell.verify("cancelLockWait", {}, proof);
    return { cancelled: false };
  };
  let noticeRereads = 0;
  const page = await lockSection({ onNoticesStale: () => (noticeRereads += 1) });
  await page.click("Cancel the request");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.submit("Unlock");
  await page.until(
    () => page.text().includes("Nothing was waiting. Check your notices for what ran."),
    "the note"
  );
  assert.equal(page.text().includes("Request cancelled."), false);
  assert.equal(noticeRereads, 1);
});

it("names where a matured request is used, and Home's card offers no way to use it", async () => {
  reads = [async () => lockedStatus(waitOf("export", "matured"))];
  const page = await lockSection();
  await page.until(() => page.fact("State"), "the request card");
  assert.equal(page.fact("State"), "Can run now");
  assert.equal(page.fact("Use it from"), "Export, on this page");
  assert.equal(page.button("Use the request that waited"), undefined);
  assert.ok(page.button("Cancel the request"));
});

it("marks the lock status as not current when a reread fails, keeping what it last read", async () => {
  reads = [
    async () => lockedStatus(waitOf("delete", "waiting")),
    () => Promise.reject(new HostedBrowserError({ code: "UNAVAILABLE", message: "down" }, 503)),
  ];
  const page = await lockSection();
  await page.until(() => page.fact("Request"), "the request card");
  assert.equal(page.text().includes("Not current"), false);
  await page.rerender(1);
  await page.until(() => page.text().includes("Not current: the last read failed."), "the mark");
  assert.equal(page.fact("Request"), "Delete the account");
});

it("states the lost path's terms, then starts the request once the emailed code passes", async () => {
  const started = waitOf("delete", "waiting");
  reads = [async () => lockedStatus(null), async () => lockedStatus(started)];
  const starts: string[] = [];
  lockApi.startLockWait = async ({ operation }) => {
    starts.push(operation);
    if (starts.length === 1)
      throw new HostedBrowserError({ code: "EMAIL_CHECK_REQUIRED", message: "email" }, 403);
    return started;
  };
  const page = await lockSection();
  await page.click("Unlock…");
  await page.click("I lost every unlock method");
  const before = Date.now();
  await page.click("Delete the account");
  const after = Date.now();
  assert.ok(
    [before, after]
      .map((now) => dayMonthTime(new Date(now + 168 * HOUR).toISOString()))
      .includes(page.fact("Can run from")!),
    `the wait's end follows the server's wait length: ${page.fact("Can run from")}`
  );
  assert.equal(page.fact("Cancelled by"), "Any unlock of this vault");
  assert.equal(
    page.fact("If the cell locks before it runs"),
    "The request ends and the vault is lost"
  );
  assert.equal(
    page.fact("Sign-in factor lost, no code"),
    "The request can’t start and the vault is lost"
  );

  await page.click("Start the request");
  await page.check("email-check-code");
  await page.until(() => page.text().includes("Request started"), "the started request");
  assert.deepEqual(starts, ["delete", "delete"]);
  assert.deepEqual(proofsAsked, ["mailbox"]);
  assert.equal(page.fact("Can run from"), dayMonthTime(started.dueAt));
});

it("says the wait's end is unknown when the server can't read its length", async () => {
  const { LostDialog } = await import("../lock-flow");
  const page = await mount(
    createElement(LostDialog, {
      status: lockedStatus(null, null),
      operation: "export",
      email: null,
      onStarted: () => undefined,
      onClose: () => undefined,
      onSignedOut: () => undefined,
    })
  );
  assert.equal(page.fact("Can run from"), "Unknown: the wait setting can’t be read");
});

async function gate(input: {
  status: LockStatus;
  run: (lock: LockedCellProof) => Promise<LockedCellRefusal>;
}) {
  const { LockedCellGate } = await import("../locked-cell");
  return mount(
    createElement(LockedCellGate<"exportLockedCell">, {
      status: input.status,
      operation: "exportLockedCell",
      arguments: { exportId: EXPORT_ID, recipient: RECIPIENT, supersedesExportId: null },
      email: "owner@example.com",
      run: input.run,
      onClose: () => undefined,
      onSignedOut: () => assert.fail("the session stays valid"),
    })
  );
}
const EXPORT_ID = "77777777-7777-4777-8777-777777777777";
const RECIPIENT = "age1examplerecipientforthegatetest";

it("sends a locked cell's export with an unlock proof bound to its id and recipient", async () => {
  const sent: LockedCellProof[] = [];
  const page = await gate({
    status: lockedStatus(null),
    run: async (lock) => {
      sent.push(lock);
      return null;
    },
  });
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.submit("Unlock");
  await page.until(() => sent.length === 1, "the export call");
  assert.ok(sent[0]);
  assert.equal("totpCode" in sent[0], false, "no app code when the account has no app");
  await cell.verify(
    "exportLockedCell",
    { exportId: EXPORT_ID, recipient: RECIPIENT, supersedesExportId: null },
    sent[0].proof
  );
});

// Date.now is the device's clock; the server's verification reads `new Date()`, the real time.
// Fast is past the minute a proof may run ahead of the server; slow outlasts its five minutes.
for (const [device, skew] of [
  ["two minutes fast", 120_000],
  ["ten minutes slow", -600_000],
] as const) {
  it(`dates a locked cell's export proof on the server's clock when the device runs ${device}`, async () => {
    const realNow = Date.now;
    const deviceClock = mock.method(Date, "now", () => realNow.call(Date) + skew);
    const sent: LockedCellProof[] = [];
    try {
      const page = await gate({
        status: lockedStatus(null),
        run: async (lock) => {
          sent.push(lock);
          return null;
        },
      });
      await page.click("Use the recovery code");
      await page.type("Recovery or contact code", cell.recoveryCode);
      await page.submit("Unlock");
      await page.until(() => sent.length === 1, "the export call");
    } finally {
      deviceClock.mock.restore();
    }
    assert.ok(sent[0]);
    await cell.verify(
      "exportLockedCell",
      { exportId: EXPORT_ID, recipient: RECIPIENT, supersedesExportId: null },
      sent[0].proof
    );
  });
}

it("has the server refuse an export proof dated outside its window on the server's clock", async () => {
  // A status that carries the fast device's clock dates the proof two minutes ahead of the server.
  const realNow = Date.now;
  const deviceClock = mock.method(Date, "now", () => realNow.call(Date) + 120_000);
  const sent: LockedCellProof[] = [];
  try {
    const page = await gate({
      status: { ...lockedStatus(null), serverNow: new Date(Date.now()).toISOString() },
      run: async (lock) => {
        sent.push(lock);
        return null;
      },
    });
    await page.click("Use the recovery code");
    await page.type("Recovery or contact code", cell.recoveryCode);
    await page.submit("Unlock");
    await page.until(() => sent.length === 1, "the export call");
  } finally {
    deviceClock.mock.restore();
  }
  assert.ok(sent[0]);
  await assert.rejects(
    cell.verify(
      "exportLockedCell",
      { exportId: EXPORT_ID, recipient: RECIPIENT, supersedesExportId: null },
      sent[0].proof
    ),
    { code: "CEREMONY_PROOF_REFUSED" }
  );
});

it("asks a locked authenticator app for its code now and the next one, then one code to export", async () => {
  const unlocks: unknown[] = [];
  lockApi.unlockCodeWrap = async (input) => {
    unlocks.push(input);
    return servedRecoveryWrap();
  };
  const sent: LockedCellProof[] = [];
  const page = await gate({
    status: { ...lockedStatus(null), totpRequired: true, totpLocked: true },
    run: async (lock) => {
      sent.push(lock);
      return null;
    },
  });
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.type("Authenticator app code", "111111");
  await page.type("The next code", "222222");
  await page.submit("Unlock");
  await page.until(() => page.button("Start the export"), "the export step");
  assert.deepEqual(unlocks, [
    { cellId: CELL, kind: "recovery", totpCode: "111111", nextTotpCode: "222222" },
  ]);

  // The unlock's pair lifted the lock, so the export asks for one fresh code.
  assert.equal(page.text().includes("The next code"), false, page.text());
  await page.type("Authenticator app code", "333333");
  await page.submit("Start the export");
  await page.until(() => sent.length === 1, "the export call");
  assert.ok(sent[0]);
  assert.equal(sent[0].totpCode, "333333");
  assert.equal("nextTotpCode" in sent[0], false);
});

it("asks for two codes once a refusal says the authenticator app has just locked", async () => {
  const unlocks: unknown[] = [];
  lockApi.unlockCodeWrap = async (input) => {
    unlocks.push(input);
    if (unlocks.length === 1)
      throw new HostedBrowserError({ code: "AUTHENTICATOR_PAIR_REQUIRED", message: "locked" }, 423);
    return servedRecoveryWrap();
  };
  const page = await gate({
    status: { ...lockedStatus(null), totpRequired: true },
    run: async () => null,
  });
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  assert.equal(page.text().includes("The next code"), false, "an unlocked app asks for one code");
  await page.type("Authenticator app code", "111111");
  await page.submit("Unlock");
  await page.until(
    () =>
      page
        .text()
        .includes(
          "Your authenticator app is locked. Enter the code it shows now and the next one."
        ),
    "the locked app's refusal"
  );
  await page.type("Authenticator app code", "222222");
  await page.type("The next code", "333333");
  await page.submit("Unlock");
  // The unlock's work runs on after its call; the test ends once the gate has moved past it.
  await page.until(() => page.button("Start the export"), "the export step");
  assert.deepEqual(unlocks, [
    { cellId: CELL, kind: "recovery", totpCode: "111111" },
    { cellId: CELL, kind: "recovery", totpCode: "222222", nextTotpCode: "333333" },
  ]);
});

it("uses a matured export request without a proof, passing the checks it asks again", async () => {
  const sent: LockedCellProof[] = [];
  const wait = waitOf("export", "matured");
  const page = await gate({
    status: lockedStatus(wait),
    run: async (lock) => {
      sent.push(lock);
      return sent.length === 1 ? { code: "FACTOR_CHECK_REQUIRED", text: "check" } : null;
    },
  });
  await page.until(() => page.button("Use the request that waited"), "the use choice");
  assert.ok(page.text().includes(`Closes ${dayMonthTime(wait.closesAt)}`));
  assert.equal(page.button("I lost every unlock method"), undefined, "one request at a time");
  await page.click("Use the request that waited");
  await page.check("authenticator-code");
  await page.until(() => sent.length === 2, "the second call");
  assert.deepEqual(sent, [null, null]);
});

it("leads an owner without a secret to the export request, not a choice of requests", async () => {
  const page = await gate({
    status: lockedStatus(null),
    run: () => assert.fail("nothing is sent before a request matures"),
  });
  await page.click("I lost every unlock method");
  await page.until(() => page.fact("Request"), "the request's terms");
  assert.equal(page.fact("Request"), "Export the vault");
  assert.equal(page.button("Delete the account"), undefined);
});

it("a late factor check cannot use a request after Cancel", async () => {
  const answer = Promise.withResolvers<void>();
  pendingCheck = answer.promise;
  let calls = 0;
  const page = await gate({
    status: lockedStatus(waitOf("export", "matured")),
    run: async () => (++calls === 1 ? { code: "FACTOR_CHECK_REQUIRED", text: "check" } : null),
  });
  await page.click("Use the request that waited");
  await page.check("authenticator-code");
  await page.click("Cancel");
  await act(async () => answer.resolve());
  assert.equal(calls, 1);
});

it("a late email check cannot start a wait after Cancel", async () => {
  const answer = Promise.withResolvers<void>();
  pendingCheck = answer.promise;
  let calls = 0;
  lockApi.startLockWait = async () => {
    if (++calls === 1)
      throw new HostedBrowserError({ code: "EMAIL_CHECK_REQUIRED", message: "email" }, 403);
    return waitOf("export", "waiting");
  };
  const page = await gate({ status: lockedStatus(null), run: () => assert.fail("no export") });
  await page.click("I lost every unlock method");
  await page.click("Start the request");
  await page.check("email-check-code");
  await page.click("Cancel");
  await act(async () => answer.resolve());
  assert.equal(calls, 1);
});

it("Back waits for a sent request before showing its outcome", async () => {
  const answer = Promise.withResolvers<TenantLockWait>();
  lockApi.startLockWait = () => answer.promise;
  reads = [async () => lockedStatus(null), async () => lockedStatus(waitOf("delete", "waiting"))];
  const page = await lockSection();
  await page.click("Unlock…");
  await page.click("I lost every unlock method");
  await page.click("Delete the account");
  await page.click("Start the request");
  await page.click("Back");
  assert.ok(page.button("Starting…"));
  await act(async () => answer.resolve(waitOf("delete", "waiting")));
  assert.match(page.text(), /Request started/);
});

it("Escape waits for a signed deletion to finish", async () => {
  const { LockedCellGate } = await import("../locked-cell");
  const answer = Promise.withResolvers<LockedCellRefusal>();
  const calls: LockedCellProof[] = [];
  let closed = false;
  const page = await mount(
    <LockedCellGate
      status={lockedStatus(null)}
      operation="deleteLockedCell"
      arguments={{}}
      email={null}
      run={async (lock) => {
        calls.push(lock);
        return answer.promise;
      }}
      onClose={() => {
        closed = true;
      }}
      onSignedOut={() => assert.fail("the session stays valid")}
    />
  );
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.submit("Unlock");
  await page.until(() => calls.length, "the deletion");
  await act(async () => {
    document
      .querySelector("dialog[open]")!
      .dispatchEvent(new window.Event("cancel", { cancelable: true }));
  });
  assert.equal(closed, false);
  await act(async () => answer.resolve({ code: null, text: "Deletion refused" }));
  assert.match(page.text(), /Deletion refused/);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]);
  await cell.verify("deleteLockedCell", {}, calls[0].proof);
});
