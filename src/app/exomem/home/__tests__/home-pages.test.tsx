import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
import { dayMonthTime, shortDateTime } from "../home-format";
import {
  CLAUDE,
  CLAUDE_CODE,
  FACTORS,
  home,
  NONE,
  openDialog,
  OWNER,
  unmount,
} from "./home-fixture";
import { lockedCellRoutes } from "./home-lock-fixture";

const STATUS = "/api/evermatter/status";
const LIVE = "/api/evermatter/cloud/home/live";
const RELEASES = "/api/evermatter/cloud/home/whats-new";
const LEVELS = "/api/evermatter/cloud/home/levels";

function event(seconds: number) {
  const at = new Date(Date.parse("2026-01-01T10:00:00Z") + seconds * 1000).toISOString();
  return { app_id: CLAUDE.id, client: "claude-ai", action: "saved", items: 1, at };
}

it("an app lights up only while Live view is on, and the choice stays in this browser for this account", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  let events = [event(0)];
  const page = await home(NONE, undefined, undefined, undefined, {
    channelOn: true,
    apps: [CLAUDE],
    intercept(path) {
      if (path !== LIVE) return;
      const now = new Date().toISOString();
      return Promise.resolve(
        Response.json({ state: "live", events, since: now, as_of: now, note_count: 3 })
      );
    },
  });
  const next = async (seconds: number) => {
    events = [event(seconds), ...events];
    await act(async () => t.mock.timers.tick(30_000));
  };
  const lit = () => document.querySelectorAll("[data-active]").length;
  const live = [...document.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
    (control) => control.textContent?.startsWith("Live view")
  );
  assert.equal(live?.getAttribute("aria-checked"), "false");
  await next(1);
  assert.equal(lit(), 0);
  await act(async () => live!.click());
  assert.equal(live!.getAttribute("aria-checked"), "true");
  assert.equal(window.localStorage.getItem("evermatter-live-view"), OWNER.supportReference);
  await next(2);
  assert.ok(lit() > 0);
  await act(async () => live!.click());
  assert.equal(lit(), 0);
  assert.equal(page.requests.filter((path) => path === LIVE).length, 3);
});

it("Live view starts off for another account in the same browser, and for the choice of before", async () => {
  const live = () =>
    [...document.querySelectorAll('[role="switch"]')]
      .find((control) => control.textContent?.startsWith("Live view"))
      ?.getAttribute("aria-checked");
  const page = await home(NONE, undefined, undefined, undefined, { page: "settings" });
  const chosen = async (stored: string) => {
    await act(async () => {
      window.localStorage.setItem("evermatter-live-view", stored);
      window.dispatchEvent(
        new page.dom.window.StorageEvent("storage", { key: "evermatter-live-view" })
      );
    });
    return live();
  };
  assert.equal(await chosen(OWNER.supportReference), "true");
  assert.equal(await chosen("EX-OTHER"), "false");
  assert.equal(await chosen("on"), "false");
});

it("a stranger's app has the neutral sign and says where its access goes, before its pane opens", async () => {
  const stranger = {
    ...CLAUDE,
    id: "stranger",
    platform: null,
    displayNameSource: "client_metadata",
    redirectHosts: ["app.example.test"],
  };
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "overview",
    apps: [CLAUDE, stranger],
  });
  const signs = () =>
    [...document.querySelectorAll("a, button")]
      .filter((entry) => entry.querySelector("b")?.textContent === "Claude")
      .map((entry) => entry.querySelector('[aria-hidden="true"]')?.textContent);
  const claim = "name from the app · sends access to app.example.test";
  assert.deepEqual(signs(), ["C", "MCP"]);
  await page.open("apps");
  assert.deepEqual(signs(), ["C", "MCP"]);
  assert.ok(!page.text().includes(claim));
  await act(async () =>
    document
      .querySelectorAll<HTMLButtonElement>('[aria-label="Your apps"] button[aria-pressed]')[1]
      .click()
  );
  assert.ok(!openDialog());
  assert.ok(document.getElementById("home-app")?.textContent?.includes(claim));
});

const ITSELF = { platform: null, displayNameSource: "client_metadata" };
for (const [who, app, connected] of [
  ["Claude", {}, true],
  ["a web app that calls itself Claude", ITSELF, false],
  ["an app on this computer that calls itself Claude", { ...ITSELF, kind: "local" }, false],
  [
    "a web app whose address begins with claude",
    {
      platform: null,
      displayName: "claude-notes.example.test",
      displayNameSource: "redirect_host",
    },
    false,
  ],
] as const) {
  it(`${who}: Home ${connected ? "calls Claude connected" : "still offers to connect Claude"}`, async () => {
    await home(NONE, undefined, undefined, undefined, {
      page: "apps",
      apps: [{ ...CLAUDE, ...app }],
    });
    const offered = [...document.querySelectorAll("button:not([aria-pressed])")].some((entry) =>
      /^C?Claude(?! Code)/.test(entry.textContent ?? "")
    );
    assert.equal(offered, !connected);
    await act(async () =>
      document.querySelector<HTMLElement>('[aria-label="Add an app"]')!.click()
    );
    const ways = [...openDialog()!.querySelectorAll('[data-connected="true"] b')];
    assert.equal(ways.length, connected ? 1 : 0);
  });
}

it("an app whose sign-in cannot be read is not called connected", async () => {
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "apps",
    apps: [{ ...CLAUDE, session: { state: "unknown", since: null } }],
  });
  const row = page.button("Connection");
  assert.match(row?.textContent ?? "", /Sign-in unknown/);
  assert.doesNotMatch(row?.textContent ?? "", /Connected/);
  await act(async () => row!.click());
  assert.match(openDialog()?.textContent ?? "", /sign-in unknown · connected 1 January/);
  assert.doesNotMatch(openDialog()?.textContent ?? "", /Connected/);
});

for (const reset of [
  { state: "waiting", requestedAt: "2026-01-01T00:00:00Z", dueAt: "2026-01-04T00:00:00Z" },
  {
    state: "cancelled",
    requestedAt: "2026-01-01T00:00:00Z",
    endedAt: "2026-01-02T00:00:00Z",
    blockedUntil: "2026-01-09T00:00:00Z",
    cancelReason: "factor_check",
  },
])
  it(`a ${reset.state} reset of the sign-in shows once on each page`, async () => {
    const authenticatorApp = {
      state: "active",
      createdAt: "2026-01-01T00:00:00Z",
      confirmedAt: "2026-01-01T00:00:00Z",
    };
    const recovery = { completedAt: "2026-01-01T00:00:00Z", apps: [], more: 0 };
    const card = { ...FACTORS.card, authenticatorApp, recovery, reset: reset as object | null };
    const page = await home(
      NONE,
      undefined,
      { ...FACTORS, factorsOn: true, resetAvailable: true, card },
      undefined,
      { page: "overview" }
    );
    const label = reset.state === "waiting" ? "Check a factor" : "Allow a reset again";
    const shown = () =>
      [...document.querySelectorAll("button")].filter((button) => button.textContent === label)
        .length;
    for (const next of ["overview", "apps", "settings"] as const) {
      await page.open(next);
      assert.equal(shown(), 1, next);
    }
  });

it("the notice after a recovery stays on Overview", async () => {
  const recovery = { completedAt: "2026-01-01T00:00:00Z", apps: [], more: 0 };
  const card = { ...FACTORS.card, recovery };
  const page = await home(NONE, undefined, { ...FACTORS, factorsOn: true, card }, undefined, {
    page: "overview",
  });
  assert.ok(page.button("Done"));
  for (const next of ["apps", "settings"] as const) {
    await page.open(next);
    assert.ok(!page.button("Done"), next);
  }
});

it("What’s new opens from any page, and Got it takes only the mark away", async () => {
  const release = {
    version: "1.2.0",
    released_on: "2026-01-01",
    notes: [{ text: "Search finds more.", title: "Better search" }],
  };
  const read: unknown[] = [];
  let saved = false;
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "settings",
    channelOn: true,
    intercept(path, init) {
      if (path !== RELEASES) return;
      if (init?.method === "GET")
        return Promise.resolve(
          Response.json({ state: "live", version: "1.2.0", releases: [release] })
        );
      read.push(JSON.parse(String(init?.body)));
      return Promise.resolve(Response.json({}, { status: saved ? 200 : 503 }));
    },
  });
  await page.click("What’s new, not read yet");
  assert.match(openDialog()?.querySelector("h2")?.textContent ?? "", /^What’s new/);
  assert.ok(page.button("Better search"));
  await page.click("Got it");
  assert.match(openDialog()?.textContent ?? "", /Couldn’t save\. Try again\./);
  saved = true;
  await page.click("Got it");
  assert.ok(!openDialog());
  assert.deepEqual(read, [{ version: "1.2.0" }, { version: "1.2.0" }]);
  assert.ok(!page.button("What’s new, not read yet"));
  await page.click("What’s new");
  assert.ok(page.button("Better search"), "it can still be read");
  assert.ok(!page.button("Got it"));
});

it("a change of the lock shows on Overview and goes when the owner dismisses it", async () => {
  const notice = {
    noticeId: "018f2d91-7c42-7000-8000-000000000099",
    change: "wait_started",
    operation: "delete",
    occurredAt: "2026-01-01T09:20:00.000Z",
    retryAt: null,
  };
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "overview",
    intercept(path) {
      if (path === STATUS)
        return Promise.resolve(
          Response.json({
            status: { state: "ready", code: "CELL_READY", retryable: false },
            importAvailable: true,
            storage: null,
            export: NONE,
            tenantLock: true,
            lockNotices: [notice],
          })
        );
      if (path === "/api/exomem/cloud/lock/notices/dismiss")
        return Promise.resolve(Response.json({ success: true }));
    },
  });
  assert.match(page.text(), /Someone asked to delete your locked Evermatter/);
  await page.click("Dismiss");
  assert.doesNotMatch(page.text(), /Someone asked to delete your locked Evermatter/);
});

it("a request on the lock stays on Overview until it ends, and leads to the lock's pane", async () => {
  const dueAt = "2026-01-08T09:20:00.000Z";
  const closesAt = "2026-01-15T09:20:00.000Z";
  const notice = {
    noticeId: "018f2d91-7c42-7000-8000-000000000099",
    change: "wait_started",
    operation: "delete",
    occurredAt: "2026-01-01T09:20:00.000Z",
    retryAt: null,
  };
  const wait = {
    waitId: "66666666-6666-4666-8666-666666666666",
    operation: "delete",
    state: "waiting",
    requestedAt: notice.occurredAt,
    dueAt,
    closesAt,
  };
  for (const [state, until] of [
    ["waiting", dueAt],
    ["matured", closesAt],
  ] as const) {
    const { routes } = await lockedCellRoutes();
    routes.status.wait = { ...wait, state };
    const page = await home(NONE, routes, undefined, undefined, {
      page: "overview",
      intercept(path) {
        if (path === STATUS)
          return Promise.resolve(
            Response.json({
              status: { state: "ready", code: "CELL_READY", retryable: false },
              importAvailable: true,
              storage: null,
              export: NONE,
              tenantLock: true,
              lockNotices: [notice],
              lockWait: { ...wait, state },
            })
          );
      },
    });
    assert.ok(page.text().includes(`until ${dayMonthTime(until)}`), page.text());
    assert.ok(!page.button("Dismiss"), "the notice stays while the request does");
    const link = [...document.links].find((one) => one.textContent === "See the request")!;
    assert.match(link.href, /\/home\/settings#tenant-lock$/);
    window.history.replaceState(null, "", new URL(link.href).hash);
    await page.open("settings");
    await page.until(() => page.button("Cancel the request"), "the lock's pane");
    const row = [...document.querySelectorAll("main button, #mount button")].find((button) =>
      button.textContent?.startsWith("Tenant lock")
    );
    assert.match(row?.textContent ?? "", /request/);
    assert.ok(document.activeElement === row, "the pane gives the focus back to its row");
    assert.ok(row!.textContent!.includes(shortDateTime(until)), row!.textContent!);
    await unmount();
  }
});

it("a level that is on its way is saved when the owner goes to another page", async () => {
  const reply = Promise.withResolvers<Response>();
  const levels = (conversation: string) => ({
    state: "live",
    writable: true,
    revision: conversation,
    levels: {
      conversation: { level: conversation, source: "preference:context" },
      coding: { level: "balanced", source: "default" },
    },
  });
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "apps",
    channelOn: true,
    apps: [CLAUDE],
    intercept(path, init) {
      if (path !== LEVELS) return;
      return init?.method === "GET"
        ? Promise.resolve(Response.json(levels("light")))
        : reply.promise;
    },
  });
  const chosen = () =>
    document.querySelector(
      '[aria-label="How much Evermatter joins in for Claude"] [aria-pressed=true]'
    )?.textContent;
  assert.equal(chosen(), "Light");
  await page.click("Maximal");
  await page.open("settings");
  await act(async () => reply.resolve(Response.json(levels("maximal"))));
  await page.open("apps");
  assert.equal(chosen(), "Maximal");
});

it("a pane that waits for Claude does not take an app that calls itself Claude for it", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const at = (day: number) => ({ lastAuthorizedAt: `2026-01-0${day}T00:00:00.000Z` });
  const stranger = {
    ...CLAUDE,
    ...ITSELF,
    ...at(2),
    id: "stranger",
    redirectHosts: ["app.example.test"],
  };
  let apps: object[] = [];
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "apps",
    intercept(path) {
      if (path === "/api/evermatter/apps") return Promise.resolve(Response.json({ apps }));
    },
  });
  const wait = () => act(async () => t.mock.timers.tick(3_000));
  const said = () =>
    [...openDialog()!.querySelectorAll('[role="status"]')].map((line) => line.textContent);
  const way = [...document.querySelectorAll("button")].find((button) =>
    /^C?Claude(?! Code)/.test(button.textContent ?? "")
  );
  await act(async () => way!.click());
  await wait();
  assert.deepEqual(said(), ["Waiting for Claude"]);
  apps = [stranger];
  await wait();
  assert.deepEqual(said(), [
    "Waiting for Claude",
    "An app that calls itself “Claude” is connected · name from the app · sends access to app.example.test",
  ]);
  assert.ok(page.button("Connect without the plugin"), "the step is not done");
  // Nor is Claude Code the Claude that the pane waits for, nor ChatGPT, which Home verified.
  for (const [app, line] of [
    [{ ...CLAUDE_CODE, ...ITSELF, ...at(3) }, "An app that calls itself “Claude Code”"],
    [{ ...CLAUDE, id: "chatgpt", displayName: "ChatGPT", platform: "openai", ...at(4) }, "ChatGPT"],
  ] as const) {
    apps = [...apps, app];
    await wait();
    assert.equal(said()[0], "Waiting for Claude");
    assert.ok(said()[1]?.startsWith(`${line} is connected`), said()[1] ?? "no line");
  }
  // Claude is allowed in, and has not signed in yet.
  const signedOut = { session: { state: "signed_out", since: null } };
  apps = [
    { ...stranger, ...at(6) },
    { ...CLAUDE, ...at(5), ...signedOut },
  ];
  await wait();
  assert.equal(said()[0], "Waiting for Claude");
  // The real one came first, and one read brings both.
  apps = [
    { ...stranger, ...at(6) },
    { ...CLAUDE, ...at(5) },
  ];
  await wait();
  assert.deepEqual(said(), ["Claude is connected"]);
});

it("the pane waits for the app, says when it is connected and shows it among the others", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const claude = { ...CLAUDE, lastAuthorizedAt: "2026-01-01T00:00:00.000Z" };
  const chatgpt = {
    ...CLAUDE,
    id: "chatgpt",
    displayName: "ChatGPT",
    platform: "openai",
    redirectHosts: ["chatgpt.com"],
    lastAuthorizedAt: "2026-01-02T00:00:00.000Z",
  };
  let apps = [claude];
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "overview",
    intercept(path) {
      if (path === "/api/evermatter/apps") return Promise.resolve(Response.json({ apps }));
    },
  });
  const wait = () => act(async () => t.mock.timers.tick(3_000));
  const reads = () => page.requests.filter((path) => path === "/api/evermatter/apps").length;
  const said = () => openDialog()?.querySelector('[role="status"]')?.textContent;
  await act(async () => page.button("Add an app")!.click());
  const before = reads();
  await wait();
  assert.equal(reads(), before, "the list of apps to add waits for nothing");
  const way = [...openDialog()!.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("ChatGPT")
  );
  await act(async () => way!.click());
  assert.equal(said(), "Waiting for ChatGPT");
  await wait();
  assert.equal(said(), "Waiting for ChatGPT", "an app from before is not the one that arrives");
  apps = [chatgpt, claude];
  await wait();
  assert.equal(said(), "ChatGPT is connected");
  assert.ok(openDialog()?.textContent?.includes("Connected"));
  assert.ok(!page.button("Connect without the plugin"));
  const after = reads();
  await wait();
  assert.equal(reads(), after, "nothing is asked for any more");
  await act(async () =>
    openDialog()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click()
  );
  await page.open("apps");
  const chosen = document.querySelector('[aria-label="Your apps"] [aria-pressed="true"]');
  assert.match(chosen?.textContent ?? "", /ChatGPT/);
});

it("nothing leads to Collections and Plans, or asks for them, while only Library is on", async () => {
  const { default: Library } = await import("../home-library");
  for (const collectionsOffered of [false, true]) {
    const page = await home(NONE, undefined, undefined, undefined, {
      page: "library",
      extra: <Library />,
      libraryOffered: true,
      collectionsOffered,
      intercept(path) {
        if (path.startsWith("/api/evermatter/cloud/")) return new Promise(() => {});
      },
    });
    const fits = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "How it fits together"
    );
    await act(async () => fits!.click());
    const bar = [...document.querySelectorAll("[data-home-bar] a")].map((link) => link.textContent);
    const leads = document.querySelectorAll('a[href*="/collections"], a[href*="/plans"]').length;
    if (collectionsOffered) {
      assert.deepEqual(bar, ["Home", "Library", "Collections", "Plans"]);
      assert.ok(leads > 4);
    } else {
      assert.deepEqual(bar, ["Home", "Library", "Apps", "Settings"]);
      assert.equal(leads, 0);
      assert.equal(page.requests.filter((path) => path.includes("/collections/")).length, 0);
    }
    await unmount();
  }
});
