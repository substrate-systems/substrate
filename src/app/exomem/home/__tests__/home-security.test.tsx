import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
import { cardCopy, flowCopy } from "../../_factors/copy";
import { lockCopy } from "../../_lock/copy";
import { FACTORS, home, nextFrame, NONE, openDialog } from "./home-fixture";
import { lockedCellRoutes } from "./home-lock-fixture";

const app = {
  id: "app",
  state: "active",
  createdAt: "2026-01-01T00:00:00Z",
  confirmedAt: "2026-01-01T00:00:00Z",
};
const factorsPath = "/api/evermatter/access/factors";

async function pressInDialog(dialog: Element, label: string) {
  const button = [...dialog.querySelectorAll("button")].find(
    (button) => button.textContent === label
  );
  assert.ok(button);
  await act(async () => button.click());
}

const tapOutside = () =>
  act(async () => {
    for (const type of ["pointerdown", "click"])
      openDialog()?.dispatchEvent(
        new window.MouseEvent(type, { bubbles: true, clientX: 5, clientY: 5 })
      );
  });

const typeAppCode = ({ window }: Awaited<ReturnType<typeof home>>["dom"]) =>
  act(async () => {
    const field = document.querySelector<HTMLInputElement>('input[name="authenticator-code"]')!;
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
      field,
      "123456"
    );
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  });

it("removing a passkey returns focus to Sign-in when its Remove button goes away", async (t) => {
  const factors = {
    ...FACTORS,
    factorsOn: true,
    card: {
      ...FACTORS.card,
      passkeys: [
        {
          id: "key",
          name: "Tablet",
          createdAt: app.createdAt,
          lastUsedAt: null,
          backedUp: true,
          userVerified: true,
        },
      ],
      factorCheckedAt: new Date().toISOString(),
    },
  };
  const page = await home(NONE, undefined, factors);
  await page.showSection(cardCopy.title);
  const frame = nextFrame(t);
  page.api.answerFactorDelete(() => {
    factors.card.passkeys = [];
    return Response.json({ success: true });
  });
  const remove = document.querySelector<HTMLButtonElement>('button[aria-label="Remove Tablet"]');
  assert.ok(remove);
  remove.focus();
  await act(async () => remove.click());
  const dialog = openDialog();
  assert.ok(dialog);
  assert.equal(document.activeElement?.textContent, "Cancel");
  await pressInDialog(dialog, "Remove");
  await frame();
  assert.ok(!remove.isConnected);
  assert.ok(!openDialog());
  assert.equal(document.activeElement?.tagName, "H2");
  assert.equal(document.activeElement?.textContent, "Sign-in");
});

it("a lost reply to removing the app closes the dialog when the reread finds no app", async () => {
  const factors = {
    ...FACTORS,
    factorsOn: true,
    card: {
      ...FACTORS.card,
      authenticatorApp: app as typeof app | null,
      factorCheckedAt: new Date().toISOString(),
    },
  };
  const page = await home(NONE, undefined, factors);
  page.api.answerFactorDelete(() => {
    factors.card.authenticatorApp = null;
    throw new TypeError("lost reply");
  });
  await page.showSection(cardCopy.title);
  await page.click("Remove");
  await pressInDialog(openDialog()!, "Remove");
  assert.deepEqual(
    page.api.factorDeletes.map((sent) => sent.path),
    [factorsPath + "/app"]
  );
  assert.ok(!openDialog());
  assert.ok(document.querySelector('button[aria-label="Add an authenticator app"]'));
});

for (const saved of [true, false]) {
  it(`after a server fault, a new recovery code ${saved ? "on the card closes" : "missing from the card keeps"} the dialog`, async () => {
    const code = { id: "old", kind: "recovery", version: 1, createdAt: app.createdAt };
    const factors = {
      ...FACTORS,
      factorsOn: true,
      tenantId: "22222222-2222-4222-8222-222222222222",
      card: {
        ...FACTORS.card,
        codeKeys: [code],
        highestCodeKeyVersion: 1,
        mailboxProofUntil: new Date(Date.now() + 600_000).toISOString(),
      },
    };
    let sent = 0;
    const page = await home(NONE, undefined, factors, undefined, {
      intercept(path, init) {
        if (path !== factorsPath + "/code-keys" || init?.method !== "PUT") return;
        sent += 1;
        if (saved) factors.card.codeKeys = [{ ...code, id: "new", version: 2 }];
        return Promise.resolve(Response.json({ success: false }, { status: 502 }));
      },
    });
    await page.showSection(cardCopy.title);
    await page.click(cardCopy.replace);
    await pressInDialog(openDialog()!, cardCopy.replace);
    const minted = openDialog()!.querySelector('[role="group"] p')!.textContent!;
    await tapOutside();
    assert.ok(openDialog(), "a tap outside does not lose the code");
    await page.click(flowCopy.saved);
    await tapOutside();
    await page.type(flowCopy.typeBackLabel("recovery"), minted);
    await page.submit(flowCopy.continue);
    await page.until(() => !openDialog() || page.button(flowCopy.tryAgain), "the outcome");
    assert.equal(sent, 1);
    await tapOutside();
    assert.equal(!!openDialog(), !saved);
    assert.equal(page.text().includes(lockCopy.newCodeNotConfirmed), !saved);
  });
}

// Catches a late answer that closes the next dialog, which then looks like a saved change.
for (const lost of [true, false]) {
  it(`the ${lost ? "lost" : "slow"} answer of a closed removal leaves the next dialog open`, async () => {
    const factors = {
      ...FACTORS,
      factorsOn: true,
      tenantId: "22222222-2222-4222-8222-222222222222",
      card: {
        ...FACTORS.card,
        authenticatorApp: app as typeof app | null,
        codeKeys: [{ id: "old", kind: "recovery", version: 1, createdAt: app.createdAt }],
        highestCodeKeyVersion: 1,
        factorCheckedAt: new Date().toISOString(),
        mailboxProofUntil: new Date(Date.now() + 600_000).toISOString(),
      },
    };
    const answer = Promise.withResolvers<Response>();
    const page = await home(NONE, undefined, factors, undefined, {
      intercept(path, init) {
        if (path === factorsPath + "/app" && init?.method === "DELETE") return answer.promise;
      },
    });
    await page.showSection(cardCopy.title);
    await page.click("Remove");
    await pressInDialog(openDialog()!, "Remove");
    await act(async () => {
      openDialog()!.dispatchEvent(new page.dom.window.Event("cancel", { cancelable: true }));
    });
    assert.ok(!openDialog());
    await page.click(cardCopy.replace);
    assert.ok(openDialog());
    factors.card.authenticatorApp = null;
    await act(async () => {
      if (lost) answer.reject(new TypeError("lost reply"));
      else answer.resolve(Response.json({ success: true }));
    });
    await page.until(
      () => document.querySelector('button[aria-label="Add an authenticator app"]'),
      "the card without the app"
    );
    assert.ok(openDialog());
  });
}

it("an unlock that comes after a new recovery code was saved does not close by a tap outside", async () => {
  const { routes } = await lockedCellRoutes();
  const factors = {
    ...FACTORS,
    factorsOn: true,
    tenantId: "22222222-2222-4222-8222-222222222222",
    card: {
      ...FACTORS.card,
      authenticatorApp: null,
      factorCheckedAt: new Date().toISOString(),
      mailboxProofUntil: new Date(Date.now() + 600_000).toISOString(),
    },
  };
  let readLock = () => {};
  const page = await home(NONE, undefined, factors, undefined, {
    intercept(path, init) {
      if (path === factorsPath + "/app" && init?.method === "POST")
        return Promise.resolve(
          Response.json({
            success: true,
            authenticatorId: "app",
            uri: "otpauth://totp/test?secret=ABCDEFGH",
            secretText: "ABCDEFGH",
          })
        );
      // The lock came on in another tab since this one read the card.
      if (path === factorsPath + "/app/confirm")
        return Promise.resolve(
          Response.json(
            { success: false, error: { code: "CEREMONY_PROOF_REFUSED", message: "locked" } },
            { status: 403 }
          )
        );
      if (path === "/api/exomem/cloud/lock")
        return new Promise((resolve) => {
          readLock = () => resolve(Response.json({ success: true, ...routes.status }));
        });
    },
  });
  await page.showSection(cardCopy.title);
  const add = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Add an authenticator app"]'
  );
  await act(async () => add!.click());
  await page.until(() => page.button(flowCopy.saved), "the recovery code");
  const minted = openDialog()!.querySelector('[role="group"] p')!.textContent!;
  await page.click(flowCopy.saved);
  await page.type(flowCopy.typeBackLabel("recovery"), minted);
  await page.submit(flowCopy.continue);
  await page.until(
    () => document.querySelector('input[name="authenticator-code"]'),
    "the app's code"
  );
  await typeAppCode(page.dom);
  await page.until(() => page.text().includes(lockCopy.working), "the read of the lock");
  await tapOutside();
  assert.ok(openDialog(), "a tap outside while the lock is read");
  await act(async () => readLock());
  await page.until(() => page.button(lockCopy.useRecoveryCode), "the unlock choices");
  await tapOutside();
  assert.ok(openDialog(), "a tap outside of the unlock");
  await act(async () =>
    openDialog()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click()
  );
  assert.ok(!openDialog(), "its cross still closes it");
});

// Catches a failure shown for an app that the server has saved, whose owner then deletes it.
for (const [outcome, saved, confirmedAt] of [
  ["confirmed", true, app.confirmedAt],
  ["still unconfirmed", false, null],
] as const) {
  it(`a lost answer to a new app's first code says that the app is ${outcome}`, async () => {
    const factors = {
      ...FACTORS,
      factorsOn: true,
      card: {
        ...FACTORS.card,
        authenticatorApp: null as unknown,
        codeKeys: [{ id: "old", kind: "recovery", version: 1, createdAt: app.createdAt }],
        highestCodeKeyVersion: 1,
        factorCheckedAt: new Date().toISOString(),
        mailboxProofUntil: new Date(Date.now() + 600_000).toISOString(),
      },
    };
    const page = await home(NONE, undefined, factors, undefined, {
      intercept(path, init) {
        if (path === factorsPath + "/app" && init?.method === "POST")
          return Promise.resolve(
            Response.json({
              success: true,
              authenticatorId: "app",
              uri: "otpauth://totp/test?secret=ABCDEFGH",
              secretText: "ABCDEFGH",
            })
          );
        if (path !== factorsPath + "/app/confirm") return;
        factors.card.authenticatorApp = { ...app, confirmedAt };
        return Promise.reject(new TypeError("lost reply"));
      },
    });
    await page.showSection(cardCopy.title);
    const add = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Add an authenticator app"]'
    );
    await act(async () => add!.click());
    await page.until(
      () => document.querySelector('input[name="authenticator-code"]'),
      "the app code"
    );
    await tapOutside();
    assert.ok(openDialog(), "a tap outside does not lose the app that was just scanned");
    await typeAppCode(page.dom);
    await page.until(
      () => page.button(flowCopy.done) || page.button(flowCopy.tryAgain),
      "the outcome"
    );
    assert.equal(!!page.button(flowCopy.done), saved);
    assert.equal(page.text().includes(lockCopy.notSavedYet), !saved);
  });
}

for (const recovered of [false, true]) {
  const close = recovered ? "Done" : "Not now";
  it(`${close} dismisses the ${recovered ? "recovery" : "sign-in"} notice and returns focus to Home`, async (t) => {
    const factors = {
      ...FACTORS,
      factorsOn: true,
      passkeysOffered: true,
      card: {
        ...FACTORS.card,
        recommendationDismissedAt: null,
        recovery: recovered ? { apps: [], more: false } : null,
      },
    };
    const dismiss = recovered ? "recovery/acknowledge" : "recommendation/dismiss";
    const page = await home(NONE, undefined, factors, undefined, {
      intercept(path, init) {
        if (path === factorsPath + "/email-check")
          return Promise.resolve(Response.json({ success: true }));
        if (path !== factorsPath + "/" + dismiss || init?.method !== "POST") return;
        Object.assign(factors.card, {
          recovery: null,
          recommendationDismissedAt: new Date().toISOString(),
        });
        return Promise.resolve(Response.json({ success: true }));
      },
    });
    const frame = nextFrame(t);
    const options = recovered
      ? ["Replace recovery code"]
      : ["Add an authenticator app", "Add a passkey"];
    for (const label of options) {
      const action = page.button(label);
      assert.ok(action);
      await act(async () => action.click());
      const dialog = openDialog();
      assert.ok(dialog);
      assert.match(dialog.textContent ?? "", recovered ? /Replace/ : /Check your email/);
      await pressInDialog(dialog, "Cancel");
      await frame();
      assert.ok(!openDialog());
    }
    const button = page.button(close);
    assert.ok(button);
    button.focus();
    await act(async () => button.click());
    await frame();
    assert.ok(!page.button(close));
    assert.equal(document.activeElement?.tagName, "H1");
    assert.deepEqual(page.api.unexpected, []);
  });
}

for (const [state, label] of [
  ["waiting", "Check a factor"],
  ["cancelled", "Allow a reset again"],
]) {
  it(`${label} checks the app and refreshes the reset notice without a passkey`, async (t) => {
    const date = new Date().toISOString();
    const cancelled = {
      state: "cancelled",
      blockedUntil: date,
      endedAt: date,
      requestedAt: date,
      cancelReason: "factor_check",
    };
    const card = {
      ...FACTORS.card,
      authenticatorApp: app,
      reset: state === "waiting" ? { state, requestedAt: date, dueAt: date } : cancelled,
    };
    const calls: unknown[] = [];
    const page = await home(
      NONE,
      undefined,
      { ...FACTORS, factorsOn: true, resetAvailable: true, card },
      undefined,
      {
        intercept(path, init) {
          if (init?.method !== "POST") return;
          if (path === factorsPath + "/check/app") {
            calls.push(JSON.parse(String(init.body)));
            card.reset = cancelled;
          } else if (path === factorsPath + "/reset/allow") {
            calls.push("allow");
            Object.assign(card, { reset: null });
          } else return;
          return Promise.resolve(Response.json({ success: true }));
        },
      }
    );
    const frame = nextFrame(t);
    const opener = page.button(label);
    assert.ok(opener);
    opener.focus();
    await act(async () => opener.click());
    const input = document.querySelector<HTMLInputElement>(
      'dialog[open] input[aria-label="Authenticator app code"]'
    );
    assert.ok(input && input === document.activeElement);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        page.dom.window.HTMLInputElement.prototype,
        "value"
      )!.set!;
      setter.call(input, "123456");
      input.dispatchEvent(new page.dom.window.Event("input", { bubbles: true }));
    });
    assert.ok(!openDialog());
    assert.ok(!page.button(label));
    assert.deepEqual(
      calls,
      state === "waiting" ? [{ code: "123456" }] : [{ code: "123456" }, "allow"]
    );
    assert.equal(Boolean(page.button("Allow a reset again")), state === "waiting");
    if (state === "cancelled") {
      await frame();
      assert.equal(document.activeElement?.tagName, "H1");
    }
  });
}
