import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
import { generateIdentity, identityToRecipient } from "age-encryption";
import { importApiDouble } from "../../../../lib/exomem-hosted/__tests__/browser-import-doubles";
import { home, NONE } from "./home-fixture";

const STATUS = "/api/evermatter/status";
const LIVE = "/api/evermatter/cloud/home/live";
const RELEASES = "/api/evermatter/cloud/home/whats-new";

it("Home reads activity on the visible interval and leaves release notes alone", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const page = await home(NONE, undefined, undefined, undefined, { channelOn: true });
  await page.show(false);
  assert.ok(!page.text().includes("Connected apps"));
  await page.show(true);
  assert.ok(page.text().includes("Connected apps"));
  const count = (path: string) => page.requests.filter((entry) => entry === path).length;
  assert.equal(count(STATUS), 1);
  assert.equal(count(LIVE), 1);
  assert.equal(count(RELEASES), 1);
  await act(async () => t.mock.timers.tick(30_000));
  assert.equal(count(STATUS), 2);
  assert.equal(count(LIVE), 2);
  assert.equal(count(RELEASES), 1);
  await act(async () => document.dispatchEvent(new page.dom.window.Event("visibilitychange")));
  assert.equal(count(LIVE), 3);
  assert.equal(count(RELEASES), 1);
});

it("sign-out stops reads and keeps its confirmation through a poll and a tab return", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const page = await home(NONE, undefined, undefined, undefined, { channelOn: true });
  await page.click("Sign out");
  const calls = page.requests.length;
  await page.show(false);
  assert.match(document.querySelector("dialog[open] h2")?.textContent ?? "", /Signed out/);
  await page.show(true);
  await act(async () => {
    t.mock.timers.tick(61_000);
    document.dispatchEvent(new page.dom.window.Event("visibilitychange"));
    window.dispatchEvent(new page.dom.window.Event("focus"));
  });
  assert.deepEqual(page.requests.slice(calls), []);
  assert.match(document.querySelector("dialog[open] h2")?.textContent ?? "", /Signed out/);
});

it("the pasted draft survives closing the import and leaving the page", async () => {
  const page = await home(NONE, undefined, undefined, undefined, { channelOn: true });
  await page.click("Add…");
  await page.type("Paste text", "An unfinished note");
  await page.click("Close");
  await page.show(false);
  await page.show(true);
  await page.click("Add…");
  assert.equal(document.querySelector("textarea")?.value, "An unfinished note");
});

it("a late read detects a new session even before a tab event", async () => {
  const apps = Promise.withResolvers<Response>();
  const page = await home(NONE, undefined, undefined, undefined, {
    intercept: (path) => (path === "/api/evermatter/apps" ? apps.promise : undefined),
  });
  assert.ok(page.text().includes("Connected apps"));
  document.cookie = "exomem_csrf=replacement";
  await act(async () => apps.resolve(Response.json({ apps: [] })));
  assert.equal(page.text(), "");
});

async function quotedStorage() {
  const tenantBinding = crypto.randomUUID();
  const pack = { quantity: 1, addedBytes: 10_000_000_000, targetBytes: 20_000_000_000 };
  const money = { amount: "198", currencyCode: "EUR" };
  const operation = {
    ...pack,
    id: crypto.randomUUID(),
    state: "preview",
    capacityBytes: null,
    quote: {
      due: money,
      tax: money,
      recurring: money,
      nextBilledAt: null,
      observedAt: new Date().toISOString(),
    },
    quoteExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    recoveryTransactionId: null,
  };
  const requests: Record<string, unknown>[] = [];
  const page = await home(NONE, undefined, undefined, undefined, {
    storageOffered: true,
    intercept(path, init) {
      if (path !== "/api/evermatter/storage") return;
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      return Promise.resolve(
        Response.json({
          success: true,
          tenantBinding,
          packs: [pack],
          operation:
            body.action === "inspect"
              ? null
              : body.action === "confirm"
                ? { ...operation, state: "applied", capacityBytes: pack.targetBytes }
                : operation,
        })
      );
    },
  });
  await page.click("Add storage");
  await page.click("Check the price");
  assert.ok(page.text().includes("Due now"));
  return { page, requests, tenantBinding, pack, operation };
}

it("a storage quote survives a page change and confirms the same operation once", async () => {
  const { page, requests, tenantBinding, pack, operation } = await quotedStorage();
  await page.show(false);
  await page.show(true);
  await page.click("Add 10 GB · €1.98 now");
  assert.ok(page.text().includes("More storage added"));
  assert.deepEqual(requests, [
    { action: "inspect" },
    { action: "preview", tenantBinding, quantity: pack.quantity },
    { action: "confirm", tenantBinding, operationId: operation.id },
  ]);
});

it("the email draft and its status poll continue while the page is away", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const page = await home(NONE);
  const reads = () =>
    page.requests.filter((path) => path === "/api/evermatter/account/email-change");
  await page.click("Change…");
  await page.type("New email", "new@example.test");
  assert.equal(reads().length, 1);
  await page.show(false);
  await act(async () => t.mock.timers.tick(30_000));
  assert.equal(reads().length, 2);
  await page.show(true);
  assert.equal(reads().length, 2);
  assert.equal(
    document.querySelector<HTMLInputElement>('dialog[open] input[type="email"]')?.value,
    "new@example.test"
  );
});

it("a sign-in in another tab discards the email draft and its pending reply", async () => {
  const reply = Promise.withResolvers<Response>();
  const page = await home(NONE, undefined, undefined, undefined, {
    intercept(path, init) {
      if (path === "/api/evermatter/account/email-change" && init?.method === "POST")
        return reply.promise;
    },
  });
  await page.click("Change…");
  await page.type("New email", "draft@example.test");
  await page.submit("Send the links");
  assert.ok(page.text().includes("Queuing the links…"));
  document.cookie = "exomem_csrf=replacement";
  await act(async () =>
    window.dispatchEvent(
      new page.dom.window.StorageEvent("storage", {
        key: "evermatter-access-session",
      })
    )
  );
  assert.equal(document.querySelector("dialog"), null);
  const calls = page.requests.length;
  await act(async () =>
    reply.resolve(
      Response.json({
        success: true,
        state: "pending",
        delivery: "queued",
        requestId: "previous",
        expiresAt: new Date().toISOString(),
      })
    )
  );
  assert.equal(page.text(), "");
  assert.equal(page.requests.length, calls);
});

it("a replacement session discards the quote before confirmation", async () => {
  const { page, requests } = await quotedStorage();
  document.cookie = "exomem_csrf=replacement";
  await act(async () => document.dispatchEvent(new page.dom.window.Event("visibilitychange")));
  assert.equal(document.querySelector("dialog"), null);
  assert.ok(!requests.some(({ action }) => action === "confirm"));
});

async function heldUpload() {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()), 1 << 20);
  const release = api.holdParts();
  const page = await home(NONE, undefined, undefined, undefined, {
    channelOn: true,
    intercept(path, init) {
      if (
        path.startsWith("/api/evermatter/cloud/imports") ||
        path.startsWith("https://storage.example.test/")
      )
        return api.receive(path, init);
    },
  });
  await page.click("Add…");
  await page.type("Paste text", "An unsaved draft");
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Files to add"]')!;
  Object.defineProperty(input, "files", { value: [new File(["A synthetic note."], "note.md")] });
  await act(async () =>
    input.dispatchEvent(new page.dom.window.Event("change", { bubbles: true }))
  );
  await page.click("Encrypt and upload");
  await page.until(() => page.text().includes("Uploading the encrypted copy…"), "the upload");
  await page.click("Close");
  const [id] = api.rows.keys();
  return { page, api, id, release };
}

it("the same upload finishes with the page unmounted and returns with the draft", async () => {
  const { page, api, id, release } = await heldUpload();
  await page.show(false);
  assert.equal(page.button("Add…"), undefined);
  const leaving = new page.dom.window.Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leaving);
  assert.ok(leaving.defaultPrevented);
  release();
  await page.until(() => api.rows.get(id)?.requested_state === "uploaded", "upload completion");
  await page.show(true);
  await page.click("Add…");
  await page.until(
    () => page.text().includes("Checking and staging your files."),
    "the same upload"
  );
  assert.equal(document.querySelector("textarea")?.value, "An unsaved draft");
  assert.deepEqual([...api.rows.keys()], [id]);
  assert.equal(api.parts.length, 1);
});

it("switching accounts drops the files and draft, aborts the upload and removes its leave prompt", async () => {
  const { page, api, id, release } = await heldUpload();
  document.cookie = "exomem_csrf=replacement";
  await act(async () => window.dispatchEvent(new page.dom.window.Event("focus")));
  await act(async () => release());
  const leaving = new page.dom.window.Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leaving);
  assert.ok(!leaving.defaultPrevented);
  assert.equal(page.text(), "");
  assert.equal(api.rows.get(id)?.requested_state, "requested");
  assert.equal(api.parts.length, 0);
});

it("a failed refresh while away keeps the last reliable figures on return", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  let offline = false;
  const page = await home(NONE, undefined, undefined, undefined, {
    channelOn: true,
    intercept(path) {
      if (offline && path === STATUS) return Promise.reject(new Error("offline"));
      if (path === LIVE) {
        const now = new Date().toISOString();
        return Promise.resolve(
          Response.json(
            offline
              ? { state: "unavailable", reason: "CELL_UNREACHABLE" }
              : { state: "live", events: [], since: now, as_of: now, note_count: 42 }
          )
        );
      }
    },
  });
  assert.match(page.text(), /42 notes/);
  await page.show(false);
  offline = true;
  await act(async () => t.mock.timers.tick(30_000));
  await page.show(true);
  assert.match(page.text(), /Showing what you saw at/);
  assert.match(page.text(), /42 notes/);
});

it("a link to Your data scrolls once, even when the page comes back", async () => {
  const apps = Promise.withResolvers<Response>();
  const page = await home(NONE, undefined, undefined, undefined, {
    intercept: (path) => (path === "/api/evermatter/apps" ? apps.promise : undefined),
  });
  const targets: string[] = [];
  page.dom.window.HTMLElement.prototype.scrollIntoView = function () {
    targets.push(this.id);
  };
  window.history.replaceState(null, "", "#your-data");
  await page.show(false);
  await act(async () => apps.resolve(Response.json({ apps: [] })));
  await page.show(true);
  await page.show(false);
  await page.show(true);
  assert.deepEqual(targets, ["your-data"]);
});
