import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
import { consentStep } from "../../../../lib/exomem-hosted/consent-state";
import { CLAUDE_CODE_PLUGIN_LINES } from "../../../../lib/exomem-hosted/client-platforms";
import { BILLING, CLAUDE, FACTORS, home, NONE, openDialog, OWNER, unmount } from "./home-fixture";

const ready = { state: "ready", code: "CELL_READY" };
const stopped = { state: "suspended", code: "EXOMEM_SUSPENDED" };
const trouble = { state: "degraded", code: "CELL_NOT_READY" };
const owner = ["Email", "Delete Evermatter", "Monthly update email", "Sign-in"];
const manage = [...owner, "Manage billing", "Add an app"];
const running = [...manage, "Export", "Add files"];
const active = [...manage, "Export", "Add text or files", "Add storage"];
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
  ["reviewer", ready, "reviewer", on, ["Add an app", "Export"], /Sample account/],
  [
    "failed payment",
    ready,
    "connect-read-only",
    /Read-only/,
    [...owner, "Fix billing", "Add an app", "Export"],
    /Nothing new is saved/,
  ],
  [
    "ended",
    ready,
    "ended",
    /Subscription ended/,
    [...owner, "Resubscribe", "Export"],
    /off for now/,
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
    ["Add an app", "Export"],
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
      apps: [CLAUDE],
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
      const button = page.button(label);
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
      apps: [CLAUDE],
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

for (const step of ["ended", "suspended"]) {
  it(`the banner of a memory that is ${step} leads to the export in Settings`, async () => {
    const page = await home(NONE, undefined, undefined, undefined, {
      page: "overview",
      intercept(path) {
        if (path === "/api/evermatter/status")
          return Promise.resolve(Response.json({ status: stopped, export: NONE }));
        if (path === "/api/evermatter/account")
          return Promise.resolve(Response.json({ account: { ...OWNER, step }, billing: BILLING }));
      },
    });
    const link = [...document.links].find((one) => one.textContent === "Export");
    assert.match(link?.href ?? "", /\/home\/settings#your-data$/);
    assert.equal(Boolean(page.button("Resubscribe")), step === "ended");
  });
}

it("a memory that is paused for an export leads to that export in Settings", async () => {
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "overview",
    intercept(path) {
      if (path === "/api/evermatter/status")
        return Promise.resolve(Response.json({ status: packing, export: NONE }));
    },
  });
  assert.match(page.text(), /Paused for your export/);
  const link = [...document.links].find((one) => one.textContent === "See the export");
  assert.match(link?.href ?? "", /\/home\/settings#your-data$/);
});

it("deleting is for good, and says to export first only where there is an export", async () => {
  for (const exportOffered of [true, false]) {
    const page = await home(NONE, undefined, undefined, undefined, { exportOffered });
    await page.click("Delete Evermatter");
    const asked = openDialog()!.textContent!;
    assert.match(asked, /for good/);
    assert.equal(asked.includes("Export first if you want a copy."), exportOffered);
    assert.equal(asked.includes("Write to support first if you want a copy."), !exportOffered);
    await unmount();
  }
});

for (const [name, status, step] of [
  ["subscribe", unpaid, "subscribe"],
  ["preparing", preparing, "connect"],
  ["deleting", deleting, "connect"],
] as const) {
  it(`the page "${name}" says whose account this is`, async () => {
    const page = await home(NONE, undefined, undefined, undefined, {
      page: "overview",
      intercept(path) {
        if (path === "/api/evermatter/status") return Promise.resolve(Response.json({ status }));
        if (path === "/api/evermatter/account")
          return Promise.resolve(Response.json({ account: { ...OWNER, step }, billing: BILLING }));
      },
    });
    await page.until(() => page.text().includes(`Signed in as ${OWNER.email}`), "the email");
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
    const close = document.querySelector<HTMLButtonElement>('dialog[open] [aria-label="Close"]');
    assert.ok(close);
    await act(async () => close.click());
    assert.ok(!document.querySelector("dialog[open]"));
  }
});

it("the first visit offers the ways in, and the pane shows the address to add", async () => {
  const page = await home(NONE, undefined, undefined, undefined, { page: "overview" });
  assert.equal(document.querySelector("h1")?.textContent, "Connect your first app");
  const ways = [...document.querySelectorAll('section[aria-label="Apps"] button')];
  assert.deepEqual(
    ways.map((way) => way.querySelector("b")?.textContent),
    ["Claude", "ChatGPT", "Claude Code", "Codex", "Another app"]
  );
  const codex = ways[3] as HTMLButtonElement;
  await act(async () => codex.click());
  const pane = document.querySelector("dialog[open]");
  assert.equal(pane?.querySelector("h2")?.textContent, "Connect Codex");
  assert.match(pane?.textContent ?? "", /https:\/\/cloud\.example\.test\/mcp\/v1/);
  await page.click("Close");
  assert.ok(!document.querySelector("dialog[open]"));
});

it("Claude Code gets its plugin's lines first, and the address on request", async () => {
  const page = await home(NONE, undefined, undefined, undefined, { page: "overview" });
  const way = [...document.querySelectorAll('section[aria-label="Apps"] button')].find(
    (button) => button.querySelector("b")?.textContent === "Claude Code"
  ) as HTMLButtonElement;
  await act(async () => way.click());
  const pane = openDialog()!;
  assert.equal(pane.querySelector("h2")?.textContent, "Connect Claude Code");
  for (const line of CLAUDE_CODE_PLUGIN_LINES) assert.ok(page.button(`Copy ${line}`), line);
  assert.doesNotMatch(pane.textContent ?? "", /mcp\/v1/);
  await page.click("Connect without the plugin");
  assert.match(pane.textContent ?? "", /https:\/\/cloud\.example\.test\/mcp\/v1/);
  for (const line of CLAUDE_CODE_PLUGIN_LINES) assert.ok(!page.button(`Copy ${line}`), line);
  assert.deepEqual(
    [...pane.querySelectorAll("h3")].map((title) => title.textContent),
    ["Add Evermatter to Claude Code", "Give it its instructions"]
  );
  const waiting = [...pane.querySelectorAll('[role="status"]')].filter((line) =>
    line.textContent?.startsWith("Waiting for")
  );
  assert.equal(waiting.length, 1, "one step waits, not two");
  await page.click("Use the plugin instead");
  assert.ok(page.button(`Copy ${CLAUDE_CODE_PLUGIN_LINES[0]}`));
});

it("each page has one title of its own, and only Overview has no way back", async () => {
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "overview",
    apps: [CLAUDE],
  });
  const titles = () => [...document.querySelectorAll("h1")].map((title) => title.textContent);
  const wayBack = () => document.querySelector("[data-way-back]");
  assert.deepEqual(titles(), ["Your memory is on"]);
  assert.ok(!wayBack());
  await page.open("apps");
  assert.deepEqual(titles(), ["Apps"]);
  assert.ok(wayBack());
  await page.open("settings");
  assert.deepEqual(titles(), ["Settings"]);
  assert.ok(wayBack());
  assert.deepEqual(page.api.unexpected, []);
});

it("a signed-out app says so on Overview and offers the way back in", async () => {
  const gone = { ...CLAUDE, session: { state: "signed_out", since: "2026-01-02T00:00:00Z" } };
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "overview",
    apps: [gone],
  });
  assert.match(page.text(), /Claude is signed out/);
  const link = [...document.links].find((link) => link.textContent === "Connect again");
  assert.match(link?.pathname ?? "", /\/home\/apps$/);
  await page.open("apps");
  await page.click("Connect again");
  assert.match(document.querySelector("dialog[open] h2")?.textContent ?? "", /Connect Claude/);
});

it("Disconnect asks once more in the app's pane and then keeps the app in view", async () => {
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "apps",
    apps: [CLAUDE],
    intercept: (path) =>
      path === "/api/evermatter/apps/claude/disconnect"
        ? Promise.resolve(Response.json({}))
        : undefined,
  });
  await page.click("Connection");
  assert.equal(openDialog()?.querySelector("h2")?.textContent, "Claude");
  await page.click("Disconnect Claude");
  await page.pressAgain("Disconnect Claude now");
  assert.match(page.text(), /It loses access until you connect it again\./);
  assert.ok(!page.requests.some((path) => path.endsWith("/disconnect")));
  await page.click("Cancel");
  assert.doesNotMatch(page.text(), /It loses access/);
  await page.click("Disconnect Claude");
  await page.click("Disconnect Claude now");
  assert.equal(page.requests.filter((path) => path.endsWith("/disconnect")).length, 1);
  assert.match(page.text(), /disconnected · to use it again, connect from Claude/);
  assert.equal(openDialog(), undefined);
  assert.equal(document.activeElement?.textContent, "Connection");
});

it("Disconnect also takes the signed-out entries of the same app that Home hides", async () => {
  const signedOut = { state: "signed_out", since: null } as const;
  const hidden = Promise.withResolvers<Response>();
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "apps",
    apps: [
      CLAUDE,
      { ...CLAUDE, id: "claude-before", session: signedOut },
      { ...CLAUDE, id: "other", displayName: "Harbor", session: signedOut },
    ],
    intercept: (path) =>
      path.endsWith("/claude-before/disconnect")
        ? hidden.promise
        : path.endsWith("/disconnect")
          ? Promise.resolve(Response.json({}))
          : undefined,
  });
  await page.click("Connection");
  await page.click("Disconnect Claude");
  await page.click("Disconnect Claude now");
  assert.deepEqual(
    page.requests.filter((path) => path.endsWith("/disconnect")),
    ["claude", "claude-before"].map((id) => `/api/evermatter/apps/${id}/disconnect`)
  );
  // The person goes on without the hidden entry's answer, and its failure disturbs nobody.
  assert.equal(openDialog(), undefined);
  assert.equal(document.activeElement?.textContent, "Connection");
  await act(async () => hidden.reject(new Error("offline")));
  assert.match(page.text(), /disconnected · to use it again, connect from Claude/);
});
