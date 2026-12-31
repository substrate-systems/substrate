import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { act } from "react";
import { FACTORS, LAPTOP, home, NONE, openDialog, protectedExport } from "./home-fixture";
import {
  NO_KEYS_SIDE_RECORDS,
  verifyCeremonyProof,
  type CeremonyArguments,
  type CeremonyProof,
} from "../../../../lib/exomem-hosted/ceremony-proof";
import type { ExomemSql } from "../../../../lib/exomem-hosted/db";
import { LOCK_CELL, LOCK_SESSION, lockedCellRoutes } from "./home-lock-fixture";
import { cardCopy } from "../../_factors/copy";
import { lockCopy } from "../../_lock/copy";
import { ceremonyPublicKey } from "../../_lock/lock-format";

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
  await page.until(() => page.text().includes("Your data"), "the loaded Home");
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
  const { root, routes, recoveryCode } = await lockedCellRoutes();
  const page = await home(NONE, routes);
  await page.click("Export");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", recoveryCode);
  await page.submit("Unlock");
  await page.until(() => page.api.exportPosts.length === 1, "the export request");
  await page.until(() => page.text().includes(PACKING_COPY), "the packing state");

  const { body } = page.api.exportPosts[0];
  assert.ok(!("totpCode" in body), "no app code when the account has no app");
  await serverAccepts(
    root,
    "exportLockedCell",
    {
      exportId: String(body.export_id),
      recipient: String(body.recipient),
      supersedesExportId: null,
    },
    body.proof
  );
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
const ACTIVE_APP = {
  id: "app-1",
  state: "active",
  createdAt: "2026-01-01T00:00:00Z",
  confirmedAt: "2026-01-01T00:00:00Z",
};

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
  await page.showSection(cardCopy.title);
  assert.ok(page.text().includes("Laptop"), "the passkey row");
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
  await page.showSection(cardCopy.title);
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
  await page.showSection(lockCopy.sectionTitle);
  await page.click("Unlock…");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.submit("Unlock");
  await page.until(() => !page.button("Unlock…"), "the unlocked lock section");
  await page.showSection(cardCopy.title);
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
  await page.showSection(cardCopy.title);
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
  await page.showSection(cardCopy.title);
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
  await page.showSection(cardCopy.title);
  assert.ok(page.text().includes("Laptop"), "the passkey row");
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
  await page.showSection(lockCopy.sectionTitle);
  await page.click("Unlock…");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", cell.recoveryCode);
  await page.submit("Unlock");
  await page.until(() => !page.button("Unlock…"), "the unlocked lock section");
  await page.show(false);
  await page.show(true);
  await page.showSection(lockCopy.sectionTitle);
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

function passkeyPrompts(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "PublicKeyCredential");
  Object.defineProperty(globalThis, "PublicKeyCredential", { configurable: true, value: class {} });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "PublicKeyCredential", original);
    else Reflect.deleteProperty(globalThis, "PublicKeyCredential");
  });
  const prompts: { signal: AbortSignal; resolve: (value: unknown) => void }[] = [];
  Object.assign(navigator, {
    credentials: {
      get({ signal }: { signal: AbortSignal }) {
        const { promise, resolve } = Promise.withResolvers<unknown>();
        prompts.push({ signal, resolve });
        return promise;
      },
    },
  });
  return prompts;
}

function credential() {
  const data = new Uint8Array(37);
  data[32] = 4;
  return {
    id: LAPTOP.credentialId,
    type: "public-key",
    rawId: data.buffer,
    response: {
      authenticatorData: data.buffer,
      clientDataJSON: data.buffer,
      signature: data.buffer,
    },
    getClientExtensionResults: () => ({ prf: { results: { first: new Uint8Array(32) } } }),
  };
}

it("Cancel dismisses the browser passkey prompt and ignores a late credential", async (t) => {
  const cell = await lockedCellRoutes();
  cell.routes.status.wraps = [{ method: "prf_passkey" }];
  const page = await home(NONE, cell.routes, undefined, undefined, {
    intercept: (path) =>
      path.endsWith("/unlock/passkey/options")
        ? Promise.resolve(Response.json({ success: true, options: { challenge: "Y2hhbGxlbmdl" } }))
        : undefined,
  });
  const prompts = passkeyPrompts(t);
  await page.showSection(lockCopy.sectionTitle);
  await page.click("Unlock…");
  await page.click(lockCopy.usePasskey);
  await page.until(() => prompts.length, "the browser prompt");
  await clickInDialog(page, "Cancel");
  await act(async () => prompts[0].resolve(credential()));
  assert.ok(!page.requests.some((path) => path.endsWith("/unlock/passkey")));
  assert.ok(prompts[0].signal.aborted);
});

it("closing Manage aborts either browser prompt during passkey enrolment", async (t) => {
  const cell = await lockedCellRoutes();
  const page = await home(
    NONE,
    cell.routes,
    {
      ...FACTORS,
      card: { ...FACTORS.card, passkeys: [LAPTOP] },
      factorsOn: true,
      passkeysOffered: true,
      lockOn: true,
    },
    undefined,
    {
      intercept: (path) =>
        path.endsWith("/unlock/passkey/options")
          ? Promise.resolve(
              Response.json({
                success: true,
                candidates: [],
                options: { challenge: "Y2hhbGxlbmdl" },
              })
            )
          : undefined,
    }
  );
  await page.showSection(lockCopy.sectionTitle);
  await page.click(lockCopy.unlock);
  await page.click(lockCopy.useRecoveryCode);
  await page.type(lockCopy.codeUnlockLabel, cell.recoveryCode);
  await page.submit(lockCopy.unlockAction);
  await page.until(() => !page.button(lockCopy.unlock), "the unlocked card");

  const prompts = passkeyPrompts(t);
  async function closeDuringPrompt(number: 1 | 2) {
    await page.click(lockCopy.manage);
    await clickInDialog(page, lockCopy.addPasskey);
    await clickInDialog(page, LAPTOP.name + lockCopy.passkeyUntested);
    await page.until(() => prompts.length, "the first prompt");
    if (number === 2) {
      await act(async () => prompts.shift()!.resolve(credential()));
      await page.until(() => prompts.length, "the second prompt");
    }
    const prompt = prompts.shift()!;
    assert.equal(prompt.signal.aborted, false);
    const dialog = openDialog();
    assert.ok(dialog);
    await act(async () => {
      dialog.dispatchEvent(new window.Event("cancel", { cancelable: true }));
    });
    assert.ok(!openDialog());
    assert.ok(prompt.signal.aborted, `closing Manage must abort prompt ${number}`);
    await act(async () => prompt.resolve(null));
  }

  await closeDuringPrompt(1);
  const any = Object.getOwnPropertyDescriptor(AbortSignal, "any")!;
  Reflect.deleteProperty(AbortSignal, "any");
  t.after(() => {
    Object.defineProperty(AbortSignal, "any", any);
  });
  await closeDuringPrompt(2);
  assert.ok(!page.requests.some((path) => path.endsWith("/wraps")));
});
