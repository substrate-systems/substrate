import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
import { FACTORS, home, nextFrame, NONE } from "./home-fixture";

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
  const frame = nextFrame(t);
  page.api.answerFactorDelete(() => {
    factors.card.passkeys = [];
    return Response.json({ success: true });
  });
  const remove = document.querySelector<HTMLButtonElement>('button[aria-label="Remove Tablet"]');
  assert.ok(remove);
  remove.focus();
  await act(async () => remove.click());
  const dialog = document.querySelector("dialog[open]");
  assert.ok(dialog);
  assert.equal(document.activeElement?.textContent, "Cancel");
  await pressInDialog(dialog, "Remove");
  await frame();
  assert.ok(!remove.isConnected);
  assert.ok(!document.querySelector("dialog[open]"));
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
  await page.click("Remove");
  await pressInDialog(document.querySelector("dialog[open]")!, "Remove");
  assert.deepEqual(
    page.api.factorDeletes.map((sent) => sent.path),
    [factorsPath + "/app"]
  );
  assert.ok(!document.querySelector("dialog[open]"));
  assert.ok(document.querySelector('button[aria-label="Add an authenticator app"]'));
});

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
      const actions = [...document.querySelectorAll("button")].filter(
        (button) => button.textContent === label
      );
      // The Sign-in section also offers the passkey action.
      assert.equal(actions.length, label === "Add a passkey" ? 2 : 1);
      for (const action of actions) {
        await act(async () => action.click());
        const dialog = document.querySelector("dialog[open]");
        assert.ok(dialog);
        assert.match(dialog.textContent ?? "", recovered ? /Replace/ : /Check your email/);
        await pressInDialog(dialog, "Cancel");
        await frame();
        assert.ok(!document.querySelector("dialog[open]"));
      }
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
    assert.ok(!document.querySelector("dialog[open]"));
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
