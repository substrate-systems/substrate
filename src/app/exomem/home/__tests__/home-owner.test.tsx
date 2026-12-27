import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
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
