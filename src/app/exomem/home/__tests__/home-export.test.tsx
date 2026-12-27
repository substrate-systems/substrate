import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
import { FACTORS, LAPTOP, home, type LockedRoutes, NONE, protectedExport } from "./home-fixture";
import {
  NO_KEYS_SIDE_RECORDS,
  verifyCeremonyProof,
  type CeremonyArguments,
  type CeremonyProof,
} from "../../../../lib/exomem-hosted/ceremony-proof";
import type { ExomemSql } from "../../../../lib/exomem-hosted/db";
import { mintCodeWrap } from "../../_lock/codes";
import { lockCopy } from "../../_lock/copy";
import { base64url, ceremonyPublicKey, keyCheckValue, newRoot } from "../../_lock/lock-format";

const PACKING_COPY =
  "Packing your notes and files… Your assistants are back in a few minutes. We’ll email you when it’s ready.";
const GENERIC_REFUSAL = "That didn’t finish. Try again in a minute.";

it("a theme menu opened while Home loads stays open when Home finishes loading", async () => {
  let answerAccount = () => {};
  const page = await home(
    NONE,
    undefined,
    undefined,
    new Promise<void>((resolve) => {
      answerAccount = resolve;
    })
  );
  const menu = () => document.querySelector('[role="menu"]');
  await page.until(() => page.text().includes("One moment."), "the loading view");
  await act(async () =>
    (document.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement).click()
  );
  assert.ok(menu(), "the click opens the menu");
  answerAccount();
  await page.until(() => page.text().includes("Connected apps"), "the loaded Home");
  assert.ok(menu(), "loading Home keeps the header, so the open menu stays open");
});

it("an encrypted export starts with a fresh id and recipient, without naming a predecessor", async () => {
  const page = await home(NONE);
  await page.click("Export");
  await page.until(() => page.api.exportPosts.length === 1, "the export request");
  await page.until(() => page.text().includes(PACKING_COPY), "the packing state");

  assert.equal(page.api.exportPosts.length, 1);
  const [{ body, headers }] = page.api.exportPosts;
  assert.equal(body.format, "age-v1");
  assert.match(
    String(body.export_id),
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  );
  assert.match(String(body.recipient), /^age1/);
  assert.ok(!("supersedes_export_id" in body));
  assert.equal(headers["x-evermatter-csrf"], "synthetic");
  assert.equal(page.button("Preparing…") !== undefined, true);
  assert.deepEqual(page.api.unexpected, []);
});

it("an expired protected export named by the server is superseded without asking", async () => {
  const expiredId = "00000000-0000-4000-8000-0000000000aa";
  const page = await home(protectedExport("expired", expiredId));
  await page.click("Export");
  await page.until(() => page.api.exportPosts.length === 1, "the export request");

  assert.equal(page.replaceDialogOpen(), false);
  assert.equal(page.api.exportPosts[0].body.supersedes_export_id, expiredId);
  assert.deepEqual(page.api.unexpected, []);
});

it("a ready protected export named by the server asks before the replacement names it", async () => {
  const readyId = "00000000-0000-4000-8000-0000000000bb";
  const page = await home(protectedExport("ready", readyId));
  await page.click("Export");
  await page.until(() => page.replaceDialogOpen(), "the replace dialog");
  assert.equal(page.api.exportPosts.length, 0);

  await page.click("Replace export");
  await page.until(() => page.api.exportPosts.length === 1, "the export request");
  assert.equal(page.api.exportPosts[0].body.supersedes_export_id, readyId);
  assert.deepEqual(page.api.unexpected, []);
});

it("a stale predecessor conflict refreshes Home to the export now packing, without the generic refusal", async () => {
  const staleId = "00000000-0000-4000-8000-0000000000cc";
  const packingId = "00000000-0000-4000-8000-0000000000dd";
  const page = await home(protectedExport("ready", staleId));
  page.api.answerExport(() => {
    page.api.setExport({
      state: "packing",
      export_id: packingId,
      requested_at: "2026-10-12T09:20:00Z",
      pauses_assistants: true,
      format: "age-v1",
      new_export_format: "age-v1",
      new_export_supersedes: packingId,
    });
    return Response.json(
      {
        success: false,
        error: {
          code: "EXPORT_CONFLICT",
          message: "that export id is in use",
          retryable: false,
        },
      },
      { status: 409 }
    );
  });

  await page.click("Export");
  await page.click("Replace export");
  await page.until(() => page.text().includes(PACKING_COPY), "the refreshed packing export");
  assert.equal(page.api.exportPosts.length, 1);
  assert.equal(page.api.exportPosts[0].body.supersedes_export_id, staleId);
  assert.ok(!page.text().includes(GENERIC_REFUSAL));
  assert.deepEqual(page.api.unexpected, []);
});

it("a locked cell's export posts an unlock proof that the server verifies against the posted id and recipient", async () => {
  const cellId = "abcdefghijklmn23";
  const tenantId = "44444444-4444-4444-8444-444444444444";
  const sessionId = "55555555-5555-4555-8555-555555555555";
  const root = newRoot();
  const recovery = await mintCodeWrap({
    kind: "recovery",
    root,
    cellId,
    rootKeyVersion: 1,
    tenantId,
    codeKeyVersion: 1,
  });
  const page = await home(NONE, {
    status: {
      cellId,
      tenantId,
      ceremonyKeyRegistered: true,
      enabled: true,
      enabledAt: "2026-10-01T09:00:00Z",
      rootKeyVersion: 1,
      savedCodeConfirmed: true,
      totpRequired: false,
      totpLocked: false,
      nextCodeKeyVersion: 2,
      activeCodeKeys: [],
      passwordPausedUntil: null,
      passwordFloorGuesses: 1e10,
      sessionId,
      serverNow: new Date().toISOString(),
      readAt: Date.now(),
      waitHours: 168,
      wait: null,
      wraps: [
        {
          wrapId: "00000000-0000-4000-8000-000000000001",
          method: "recovery_code",
          createdAt: "2026-10-01T09:00:00Z",
        },
      ],
    },
    codeWrap: {
      wrapId: "00000000-0000-4000-8000-000000000001",
      wrap: recovery.wrap,
      keyCheckValue: base64url(keyCheckValue(root, cellId, 1)),
      rootKeyVersion: 1,
    },
  });
  await page.click("Export");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", recovery.code);
  await page.submit("Unlock");
  await page.until(() => page.api.exportPosts.length === 1, "the export request");
  await page.until(() => page.text().includes(PACKING_COPY), "the packing state");

  const { body } = page.api.exportPosts[0];
  assert.ok(!("totpCode" in body), "no app code when the account has no app");
  const publicKey = Buffer.from(await ceremonyPublicKey(root, cellId, 1));
  // The challenge ledger's insert answers one row: this proof is the cell's first.
  const tx: ExomemSql = async (_strings, ...values) => ({
    rows: [{ challenge_digest: values[0] }],
  });
  await verifyCeremonyProof(tx, {
    op: "exportLockedCell",
    args: {
      exportId: String(body.export_id),
      recipient: String(body.recipient),
      supersedesExportId: null,
    },
    sessionId,
    cell: cellId,
    proof: body.proof as never,
    records: {
      ...NO_KEYS_SIDE_RECORDS,
      ceremonyPublicKey: async (_tx, cell) => (cell === cellId ? publicKey : null),
    },
  });
  assert.deepEqual(page.api.unexpected, []);
});

it("the factors card warns an app-only owner with the lock on that losing the app device and every code loses the vault", async () => {
  const page = await home(NONE, undefined, {
    ...FACTORS,
    card: {
      ...FACTORS.card,
      authenticatorApp: {
        id: "app-1",
        state: "active",
        createdAt: "2026-01-01T00:00:00Z",
        confirmedAt: "2026-01-01T00:00:00Z",
      },
      recommendationDismissedAt: null,
    },
    factorsOn: true,
    passkeysOffered: true,
    lockOn: true,
  });
  await page.until(() => page.button("Add a passkey"), "the factors recommendation");
  assert.ok(page.text().includes(lockCopy.onlySignInFactorLoss), page.text());
});

// Home's sign-in factor removals under the tenant lock: the unlock, the proof the server verifies,
// the root the tab already holds, and the unchanged path with the lock off.
const LOCK_CELL = "abcdefghijklmn23";
const LOCK_TENANT = "44444444-4444-4444-8444-444444444444";
const LOCK_SESSION = "55555555-5555-4555-8555-555555555555";
const ACTIVE_APP = {
  id: "app-1",
  state: "active",
  createdAt: "2026-01-01T00:00:00Z",
  confirmedAt: "2026-01-01T00:00:00Z",
};

async function lockedCellRoutes() {
  const root = newRoot();
  const recovery = await mintCodeWrap({
    kind: "recovery",
    root,
    cellId: LOCK_CELL,
    rootKeyVersion: 1,
    tenantId: LOCK_TENANT,
    codeKeyVersion: 1,
  });
  const routes: LockedRoutes = {
    status: {
      cellId: LOCK_CELL,
      tenantId: LOCK_TENANT,
      ceremonyKeyRegistered: true,
      enabled: true,
      enabledAt: "2026-10-01T09:00:00Z",
      rootKeyVersion: 1,
      savedCodeConfirmed: true,
      totpRequired: false,
      totpLocked: false,
      nextCodeKeyVersion: 2,
      activeCodeKeys: [],
      passwordPausedUntil: null,
      passwordFloorGuesses: 1e10,
      sessionId: LOCK_SESSION,
      serverNow: new Date().toISOString(),
      readAt: Date.now(),
      waitHours: 168,
      wait: null,
      wraps: [
        {
          wrapId: "00000000-0000-4000-8000-000000000001",
          method: "recovery_code",
          createdAt: "2026-10-01T09:00:00Z",
        },
      ],
    },
    codeWrap: {
      wrapId: "00000000-0000-4000-8000-000000000001",
      wrap: recovery.wrap,
      keyCheckValue: base64url(keyCheckValue(root, LOCK_CELL, 1)),
      rootKeyVersion: 1,
    },
  };
  return { root, recoveryCode: recovery.code, routes };
}

/** The server's own verification of a posted proof against the cell's ceremony key. */
async function serverAccepts<O extends "revokePasskey" | "removeApp" | "exportLockedCell">(
  root: Uint8Array,
  op: O,
  args: CeremonyArguments[O],
  proof: unknown
) {
  const publicKey = Buffer.from(await ceremonyPublicKey(root, LOCK_CELL, 1));
  const tx: ExomemSql = async (_strings, ...values) => ({
    rows: [{ challenge_digest: values[0] }],
  });
  await verifyCeremonyProof(tx, {
    op,
    args,
    sessionId: LOCK_SESSION,
    cell: LOCK_CELL,
    proof: proof as CeremonyProof,
    records: {
      ...NO_KEYS_SIDE_RECORDS,
      ceremonyPublicKey: async (_tx, cell) => (cell === LOCK_CELL ? publicKey : null),
    },
  });
}

/** A button of the open dialog: the card's row and Home's closed dialogs have their own. */
async function clickInDialog(page: Awaited<ReturnType<typeof home>>, label: string) {
  const inDialog = () =>
    [...document.querySelectorAll("dialog[open] button")].find(
      (element) => element.textContent === label
    ) as HTMLButtonElement | undefined;
  await page.until(inDialog, `the dialog's "${label}"`);
  await act(async () => inDialog()!.click());
}

/** The removal step's own button: the card's "Remove" sits outside the dialog. */
const removeInDialog = () =>
  [...document.querySelectorAll("dialog[open] form button")].find(
    (element) => element.textContent === "Remove"
  );

/** Sends the open removal dialog's form. */
async function submitRemoveDialog(page: Awaited<ReturnType<typeof home>>) {
  await page.until(removeInDialog, "the dialog's Remove");
  await act(async () => {
    removeInDialog()!
      .closest("form")!
      .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
}

it("under the lock, a passkey's Remove runs the unlock and posts a proof the server verifies", async () => {
  const cell = await lockedCellRoutes();
  const page = await home(NONE, cell.routes, {
    ...FACTORS,
    card: { ...FACTORS.card, passkeys: [LAPTOP] },
    factorsOn: true,
    passkeysOffered: true,
    lockOn: true,
  });
  await page.until(() => page.text().includes("Laptop"), "the passkey row");
  await page.click("Remove");
  await clickInDialog(page, "Remove");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.submit("Unlock");
  await page.until(() => page.api.factorDeletes.length === 1, "the removal");

  const [removal] = page.api.factorDeletes;
  assert.equal(removal.path, `/api/evermatter/access/factors/passkeys/${LAPTOP.id}`);
  await serverAccepts(
    cell.root,
    "revokePasskey",
    { credentialId: LAPTOP.credentialId },
    removal.body?.proof
  );
  assert.deepEqual(page.api.unexpected, [], "no factor check was asked");
});

it("under the lock, a cancelled unlock removes nothing and says so", async () => {
  const cell = await lockedCellRoutes();
  const page = await home(NONE, cell.routes, {
    ...FACTORS,
    card: { ...FACTORS.card, authenticatorApp: ACTIVE_APP },
    factorsOn: true,
    lockOn: true,
  });
  await page.click("Remove");
  await clickInDialog(page, "Remove");
  await page.until(() => page.button("Use the recovery code"), "the unlock");
  await clickInDialog(page, "Cancel");
  await page.until(() => page.text().includes("Nothing was removed."), "the note");
  assert.deepEqual(page.api.factorDeletes, []);
});

it("under the lock, a tab that already unlocked signs the app's removal without a second unlock", async () => {
  const cell = await lockedCellRoutes();
  const page = await home(NONE, cell.routes, {
    ...FACTORS,
    card: { ...FACTORS.card, authenticatorApp: ACTIVE_APP },
    factorsOn: true,
    lockOn: true,
  });
  await page.click("Unlock…");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.submit("Unlock");
  await page.until(() => !page.button("Unlock…"), "the unlocked lock section");
  await page.click("Remove");
  await clickInDialog(page, "Remove");
  await page.until(() => page.api.factorDeletes.length === 1, "the removal");

  assert.equal(page.api.codeUnlocks(), 1);
  const [removal] = page.api.factorDeletes;
  assert.equal(removal.path, "/api/evermatter/access/factors/app");
  await serverAccepts(cell.root, "removeApp", { appId: ACTIVE_APP.id }, removal.body?.proof);
});

it("under the lock, removing the app asks for its code, stays open on a wrong one and sends the next with a proof", async () => {
  const cell = await lockedCellRoutes();
  const page = await home(
    NONE,
    { ...cell.routes, status: { ...cell.routes.status, totpRequired: true } },
    {
      ...FACTORS,
      card: { ...FACTORS.card, authenticatorApp: ACTIVE_APP },
      factorsOn: true,
      lockOn: true,
    }
  );
  page.api.answerFactorDelete((count) =>
    count === 1
      ? Response.json(
          { success: false, error: { code: "FACTOR_REFUSED", message: "refused" } },
          { status: 403 }
        )
      : null
  );
  await page.click("Remove");
  await clickInDialog(page, "Remove");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.type("Authenticator app code", "111111");
  await page.submit("Unlock");
  // The unlock spent its code: the removal asks for the app's next one before it sends.
  await page.until(removeInDialog, "the app code step");
  assert.equal(page.api.factorDeletes.length, 0);
  await page.type("Authenticator app code", "222222");
  await submitRemoveDialog(page);
  await page.until(() => page.text().includes(lockCopy.appCodeRefused), "the refusal");
  await page.type("Authenticator app code", "333333");
  await submitRemoveDialog(page);
  await page.until(() => page.api.factorDeletes.length === 2, "the second removal");

  const [, removal] = page.api.factorDeletes;
  assert.equal(removal.body?.totpCode, "333333");
  await serverAccepts(cell.root, "removeApp", { appId: ACTIVE_APP.id }, removal.body?.proof);
});

it("under the lock, removing the app sends its current and next codes once a refusal says the app is locked", async () => {
  const cell = await lockedCellRoutes();
  const page = await home(
    NONE,
    { ...cell.routes, status: { ...cell.routes.status, totpRequired: true } },
    {
      ...FACTORS,
      card: { ...FACTORS.card, authenticatorApp: ACTIVE_APP },
      factorsOn: true,
      lockOn: true,
    }
  );
  page.api.answerFactorDelete((count) =>
    count === 1
      ? Response.json(
          { success: false, error: { code: "AUTHENTICATOR_PAIR_REQUIRED", message: "locked" } },
          { status: 423 }
        )
      : null
  );
  await page.click("Remove");
  await clickInDialog(page, "Remove");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.type("Authenticator app code", "111111");
  await page.submit("Unlock");
  await page.until(removeInDialog, "the app code step");
  assert.equal(
    page.text().includes(lockCopy.totpNextLabel),
    false,
    "an unlocked app asks one code"
  );
  await page.type("Authenticator app code", "222222");
  await submitRemoveDialog(page);
  await page.until(
    () => page.text().includes(lockCopy.authenticatorPairRequired),
    "the locked app's refusal"
  );
  await page.type("Authenticator app code", "333333");
  await page.type(lockCopy.totpNextLabel, "444444");
  await submitRemoveDialog(page);
  await page.until(() => page.api.factorDeletes.length === 2, "the second removal");

  const [first, removal] = page.api.factorDeletes;
  assert.equal(first.body?.totpCode, "222222");
  assert.equal(first.body?.nextTotpCode, undefined);
  assert.equal(removal.body?.totpCode, "333333");
  assert.equal(removal.body?.nextTotpCode, "444444");
  await serverAccepts(cell.root, "removeApp", { appId: ACTIVE_APP.id }, removal.body?.proof);
});

it("with the lock off, a passkey's Remove sends no proof and asks for no unlock", async () => {
  const page = await home(NONE, undefined, {
    ...FACTORS,
    card: {
      ...FACTORS.card,
      passkeys: [LAPTOP],
      methods: ["email", "passkey"],
      factorCheckedAt: new Date().toISOString(),
    },
    factorsOn: true,
    passkeysOffered: true,
    lockOn: false,
  });
  await page.until(() => page.text().includes("Laptop"), "the passkey row");
  await page.click("Remove");
  await clickInDialog(page, "Remove");
  await page.until(() => page.api.factorDeletes.length === 1, "the removal");
  assert.deepEqual(page.api.factorDeletes, [
    { path: `/api/evermatter/access/factors/passkeys/${LAPTOP.id}`, body: undefined },
  ]);
  assert.equal(page.text().includes("Use the recovery code"), false);
});

it("the held root and the export's own unlock survive a change of page", async () => {
  const cell = await lockedCellRoutes();
  const page = await home(NONE, cell.routes);
  await page.click("Unlock…");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.submit("Unlock");
  await page.until(() => !page.button("Unlock…"), "the unlocked lock section");
  await page.show(false);
  await page.show(true);
  await page.until(() => page.text().includes(lockCopy.unlockedBody), "the held root");

  await page.click("Export");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.show(false);
  await page.show(true);
  await page.submit("Unlock");
  await page.until(() => page.api.exportPosts.length === 1, "the export request");
  const { body } = page.api.exportPosts[0];
  await serverAccepts(
    cell.root,
    "exportLockedCell",
    {
      exportId: String(body.export_id),
      recipient: String(body.recipient),
      supersedesExportId: null,
    },
    body.proof
  );
});

it("a replacement session cannot finish an export waiting for unlock", async () => {
  const cell = await lockedCellRoutes();
  const page = await home(NONE, cell.routes);
  await page.click("Export");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  document.cookie = "exomem_csrf=replacement";
  await act(async () => window.dispatchEvent(new page.dom.window.Event("focus")));
  assert.ok(document.querySelector("dialog") === null);
  assert.deepEqual(page.api.exportPosts, []);
  assert.equal(page.api.codeUnlocks(), 0);
});

it("Cancel dismisses the browser passkey prompt and ignores a late credential", async (t) => {
  const cell = await lockedCellRoutes();
  cell.routes.status.wraps = [{ method: "prf_passkey" }];
  const page = await home(NONE, cell.routes, undefined, undefined, {
    intercept: (path) =>
      path.endsWith("/unlock/passkey/options")
        ? Promise.resolve(Response.json({ success: true, options: { challenge: "Y2hhbGxlbmdl" } }))
        : undefined,
  });
  const original = Object.getOwnPropertyDescriptor(globalThis, "PublicKeyCredential");
  Object.defineProperty(globalThis, "PublicKeyCredential", { configurable: true, value: class {} });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "PublicKeyCredential", original);
    else Reflect.deleteProperty(globalThis, "PublicKeyCredential");
  });
  const answer = Promise.withResolvers<unknown>();
  const signals: AbortSignal[] = [];
  Object.assign(navigator, {
    credentials: {
      get({ signal }: { signal: AbortSignal }) {
        signals.push(signal);
        return answer.promise;
      },
    },
  });
  await page.click("Unlock…");
  await page.click(lockCopy.usePasskey);
  await page.until(() => signals.length, "the browser prompt");
  await clickInDialog(page, "Cancel");
  const data = new Uint8Array(37);
  data[32] = 4;
  await act(async () =>
    answer.resolve({
      id: "AQ",
      type: "public-key",
      rawId: data.buffer,
      response: {
        authenticatorData: data.buffer,
        clientDataJSON: data.buffer,
        signature: data.buffer,
      },
      getClientExtensionResults: () => ({ prf: { results: { first: new Uint8Array(32) } } }),
    })
  );
  assert.ok(!page.requests.some((path) => path.endsWith("/unlock/passkey")));
  assert.ok(signals[0].aborted);
});
