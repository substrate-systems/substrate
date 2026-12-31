import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
import { consentStep } from "../../../../lib/exomem-hosted/consent-state";
import { BILLING, FACTORS, home, NONE, OWNER } from "./home-fixture";

const ready = { state: "ready", code: "CELL_READY" };
const stopped = { state: "suspended", code: "EXOMEM_SUSPENDED" };
const trouble = { state: "degraded", code: "CELL_NOT_READY" };
const owner = ["Change…", "Delete…", "Turn on", "Add an authenticator app"];
const manage = [...owner, "Manage billing", "Set up"];
const running = [...manage, "Export", "Add files…"];
const active = [...manage, "Export", "Add…", "Add storage"];
const on = /memory is on/;

const trial = consentStep({ effectiveState: "active", sourceState: "trialing" });
const hold = { ...trouble, code: "CELL_PAUSED_FOR_HOLD" };
const returning = { ...trouble, code: "CELL_RETURNING" };
const packing = { ...trouble, code: "CELL_PAUSED_FOR_EXPORT" };
const deleting = { state: "deletion_pending", code: "DELETION_PENDING" };
const deleted = { state: "deleted", code: "EXOMEM_DELETED" };
const unpaid = { state: "awaiting_payment", code: "PAYMENT_REQUIRED" };
const preparing = { state: "preparing", code: "TENANT_PREPARING" };

type Screen = [
  name: string,
  status: typeof ready | null,
  account: string,
  heading: RegExp,
  controls: string[],
  detail?: RegExp,
  notes?: number,
];

// A trial reaches Home as an ordinary connectable account. Admission itself precedes Home.
const screens: Screen[] = [
  ["active", ready, "connect", on, active, /7 notes/, 7],
  ["empty", ready, "connect", on, active, /No notes yet/, 0],
  ["trial", ready, trial, on, active],
  ["reviewer", ready, "reviewer", on, ["Set up", "Export"], /Sample account/],
  [
    "failed payment",
    ready,
    "connect-read-only",
    /Read-only/,
    [...owner, "Fix billing", "Set up", "Export"],
    /saving is paused/,
  ],
  [
    "ended",
    ready,
    "ended",
    /Subscription ended/,
    [...owner, "Resubscribe", "Export"],
    /Off for now/,
  ],
  [
    "paused subscription",
    stopped,
    "paused",
    /subscription is paused/,
    [...manage, "Resume subscription", "Export"],
  ],
  ["suspension", stopped, "suspended", /is suspended/, [...manage, "Export"]],
  ["trouble", trouble, "connect", /memories are safe/, running],
  ["export pause", packing, "connect", /Paused for your export/, running],
  ["maintenance pause", hold, "connect", /Paused for maintenance/, running],
  [
    "return after a pause",
    returning,
    "connect",
    /is coming back/,
    [...running, "Check again"],
    /starting again\. This usually takes a few minutes\..*If it doesn’t come back/,
  ],
  [
    "unknown account",
    ready,
    "unknown",
    /^Your Evermatter$/,
    ["Set up", "Export"],
    /account details can’t be read/,
  ],
  [
    "disconnected",
    null,
    "connect",
    /Can’t reach/,
    [...manage, "Try now"],
    /can’t be read right now/,
  ],
  ["deleting", deleting, "connect", /Closing/, []],
  ["deleted", deleted, "connect", /removed/, []],
  ["awaiting first payment", unpaid, "subscribe", /Subscribe/, ["Subscribe"]],
  ["awaiting a cell", preparing, "connect", /Setting up/, ["Check again"]],
];

const actions = new Set(screens.flatMap(([, , , , controls]) => controls));
for (const [name, status, step, heading, controls, detail, notes] of screens) {
  it(`Home shows the available actions for ${name}`, async () => {
    const page = await home(NONE, undefined, { ...FACTORS, factorsOn: true }, undefined, {
      storageOffered: true,
      channelOn: true,
      intercept(path) {
        if (path === "/api/evermatter/account") {
          if (step === "unknown") return Promise.reject(new Error("offline"));
          if (step === "reviewer")
            return Promise.resolve(
              Response.json({
                account: { ...OWNER, kind: "reviewer", monthlyUpdateEmail: null },
                billing: {
                  source: "complimentary",
                  checkoutAvailable: false,
                  portalAvailable: false,
                },
              })
            );
          return Promise.resolve(Response.json({ account: { ...OWNER, step }, billing: BILLING }));
        }
        if (path === "/api/evermatter/status") {
          if (!status) return Promise.reject(new Error("offline"));
          return Promise.resolve(
            Response.json({
              status,
              export: NONE,
              importAvailable:
                status.state === "ready"
                  ? !["ended", "connect-read-only"].includes(step)
                  : status.state === "degraded",
            })
          );
        }
        if (notes !== undefined && path === "/api/evermatter/cloud/home/live") {
          const now = new Date().toISOString();
          return Promise.resolve(
            Response.json({ state: "live", events: [], since: now, as_of: now, note_count: notes })
          );
        }
      },
    });
    assert.match(document.querySelector("h1")?.textContent ?? "", heading);
    if (detail) assert.match(page.text(), detail);
    for (const label of actions) {
      const button =
        page.button(label) ??
        document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      assert.equal(Boolean(button), controls.includes(label), label);
      if (button)
        assert.ok(
          !button.matches(":disabled, [aria-disabled=true]") && !button.closest("[inert]"),
          label
        );
    }
  });
}

for (const retry of ["Try now", "Check again"]) {
  it(`${retry} reaches the ready account without waiting for the next poll`, async () => {
    let waiting = true;
    const page = await home(NONE, undefined, undefined, undefined, {
      intercept(path) {
        if (waiting && path === "/api/evermatter/status")
          return retry === "Try now"
            ? Promise.reject(new Error("offline"))
            : Promise.resolve(Response.json({ status: preparing }));
      },
    });
    waiting = false;
    assert.ok(page.button(retry));
    await page.click(retry);
    assert.match(document.querySelector("h1")!.textContent!, on);
    assert.ok(!page.button(retry));
    assert.ok(page.button("Export"));
  });
}

it("the trouble notice links to service status and copies the account reference", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await home(NONE, undefined, undefined, undefined, {
    intercept(path) {
      if (path === "/api/evermatter/status")
        return Promise.resolve(Response.json({ status: trouble }));
    },
  });
  const status = [...document.links].find((link) => link.textContent?.includes("Status page"));
  assert.equal(status?.getAttribute("href"), "https://status.example.test");
  const writeText = t.mock.fn(async () => {});
  Object.assign(navigator, { clipboard: { writeText } });
  const copy = [...document.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Copy reference")
  );
  assert.ok(copy);
  await act(async () => copy.click());
  assert.deepEqual(
    writeText.mock.calls.map((call) => call.arguments),
    [[OWNER.supportReference]]
  );
  assert.match(copy.textContent!, /Copied/);
  await act(async () => t.mock.timers.tick(1800));
  assert.doesNotMatch(copy.textContent!, /Copied/);
});

for (const step of ["ended", "suspended"]) {
  it(`support can supply a copy when ${step} without checkout or export`, async () => {
    const page = await home(NONE, undefined, undefined, undefined, {
      exportOffered: false,
      intercept(path) {
        if (path === "/api/evermatter/status")
          return Promise.resolve(Response.json({ status: stopped }));
        if (path === "/api/evermatter/account")
          return Promise.resolve(
            Response.json({
              account: { ...OWNER, step },
              billing: { ...BILLING, checkoutAvailable: false, portalAvailable: false },
            })
          );
      },
    });
    assert.ok(!page.button("Export"));
    assert.ok(!page.button("Resubscribe"));
    const support = [...document.links].find((link) => link.textContent === "Contact support");
    assert.match(support?.pathname ?? "", /^\/(exomem\/)?support$/);
    assert.ok(page.text().includes(OWNER.supportReference));
  });
}

it("the storage warning and plan both open a usable choice of extra space", async () => {
  const page = await home(NONE, undefined, undefined, undefined, {
    storageOffered: true,
    intercept(path) {
      if (path === "/api/evermatter/status")
        return Promise.resolve(
          Response.json({
            status: ready,
            storage: {
              state: "known",
              used_bytes: 900_000_000,
              filesystem_bytes: 1_000_000_000,
              observed_at: new Date().toISOString(),
            },
          })
        );
      if (path === "/api/evermatter/storage")
        return Promise.resolve(
          Response.json({
            success: true,
            tenantBinding: crypto.randomUUID(),
            operation: null,
            packs: [{ quantity: 1, addedBytes: 10_000_000_000, targetBytes: 11_000_000_000 }],
          })
        );
    },
  });
  assert.match(page.text(), /90% full/);
  const buttons = [...document.querySelectorAll("button")].filter(
    (button) => button.textContent === "Add storage"
  );
  assert.equal(buttons.length, 2);
  for (const button of buttons) {
    await act(async () => button.click());
    assert.ok(document.querySelector('dialog[open] input[type="radio"]'));
    assert.ok(page.button("Check the price"));
    const cancel = [...document.querySelectorAll<HTMLButtonElement>("dialog[open] button")].find(
      (button) => button.textContent === "Cancel"
    );
    assert.ok(cancel);
    await act(async () => cancel.click());
    assert.ok(!document.querySelector("dialog[open]"));
  }
});
