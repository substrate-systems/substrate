import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PaddlePricePreview } from "@/lib/paddle";
import { CLOUD_ENCRYPTED_EXPORT_FORMAT } from "@/lib/exomem/cloud-export-contract";
import {
  parseStorage,
  type HomeAccount,
  type HomeActivity,
  type HomeApp,
  type HomeBilling,
  type HomeExport,
} from "../home-api";
import type { Lifecycle } from "../home-state";
import {
  activityFacts,
  appGlyph,
  appMeta,
  appState,
  banner,
  deletionLinkMinutes,
  exportPredecessor,
  exportView,
  homeMode,
  keepLiveRead,
  appsByContext,
  levelsView,
  liveLine,
  lostRead,
  notices,
  planView,
  showsUsualPrice,
  signedOutApp,
  statusCopy,
  storageView,
  subscribeView,
  whatsNewView,
  withoutLeftovers,
  type HomeVariant,
} from "../home-view";

// Every case renders in UTC at a fixed moment, so dates read the same on any machine.
const NOW = Date.parse("2026-10-12T10:00:00Z");
const clock = { now: NOW, timeZone: "UTC" };
const READY: Lifecycle = { state: "ready", code: "CELL_READY", retryable: false };
const NONE: ReadonlySet<string> = new Set();

function account(overrides: Partial<HomeAccount> = {}): HomeAccount {
  return {
    kind: "owner",
    email: "owner@example.test",
    timeZone: { value: null, reason: "not_recorded" },
    supportReference: "EX-7Q4M",
    step: "connect",
    plan: {
      source: "paddle",
      name: { value: "Exomem · monthly", reason: null },
      priceId: { value: "pri_example", reason: null },
      friendPrice: { offered: false, applied: false, inviterName: null },
    },
    nextPaymentAt: { value: "2026-10-31T09:00:00Z", reason: null },
    nextPaymentAmount: { value: null, reason: "not_reported" },
    readOnlyUntil: { value: null, reason: "not_past_due" },
    endsAt: { value: null, reason: "not_ending" },
    endedAt: { value: null, reason: "not_ended" },
    keptUntil: { value: null, reason: "not_ended" },
    reviewerEndsAt: { value: null, reason: "not_reviewer" },
    monthlyUpdateEmail: { enabled: false, invited: false },
    ...overrides,
  };
}

function activity(overrides: Partial<Extract<HomeActivity, { state: "live" }>> = {}) {
  return {
    state: "live",
    since: "2026-10-12T08:00:00Z",
    as_of: "2026-10-12T10:00:00Z",
    note_count: 11402,
    events: [],
    ...overrides,
  } as HomeActivity;
}

function app(overrides: Partial<HomeApp> = {}): HomeApp {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    displayName: "Claude",
    displayNameSource: "platform",
    platform: "claude",
    kind: "web",
    context: "conversation",
    redirectHosts: ["claude.example.test"],
    redirectSchemes: [],
    connectedAt: "2026-10-05T09:00:00Z",
    lastAuthorizedAt: "2026-10-05T09:00:00Z",
    lastUsedAt: null,
    session: { state: "signed_in", since: null },
    ...overrides,
  };
}

describe("which Home the owner sees", () => {
  it("shows an ended subscription as ended, though its kept cell still serves", () => {
    // A cancelled account keeps a read-only cell that passes readiness. Reading the
    // lifecycle alone would tell this owner their memory is on.
    assert.deepEqual(homeMode(READY, account({ step: "ended" }), "known"), {
      kind: "home",
      variant: "ended",
    });
  });

  it("shows a failed payment as read-only", () => {
    assert.deepEqual(homeMode(READY, account({ step: "connect-read-only" }), "known"), {
      kind: "home",
      variant: "readonly",
    });
  });

  it("tells an owner-paused subscription from an operator suspension", () => {
    const stopped: Lifecycle = { state: "suspended", code: "EXOMEM_SUSPENDED", retryable: false };
    assert.deepEqual(homeMode(stopped, account({ step: "paused" }), "known"), {
      kind: "home",
      variant: "paused",
    });
    assert.deepEqual(homeMode(stopped, account({ step: "suspended" }), "known"), {
      kind: "home",
      variant: "suspended",
    });
  });

  it("shows a status it never read as unread, not as trouble or a failed account read", () => {
    const unread: Lifecycle = { state: "unread", code: "STATUS_UNREAD", retryable: true };
    assert.deepEqual(homeMode(unread, account(), "known"), { kind: "home", variant: "unread" });
    assert.deepEqual(statusCopy("unread", false, null, clock, false), {
      headline: "Can’t reach Evermatter",
      statusLine: null,
    });
  });

  it("shows a pause for an export or for maintenance as a pause, not as trouble", () => {
    const held: Lifecycle = { state: "degraded", code: "CELL_PAUSED_FOR_EXPORT", retryable: true };
    const failing: Lifecycle = { state: "degraded", code: "CELL_NOT_READY", retryable: true };
    assert.deepEqual(homeMode(held, account(), "known"), { kind: "home", variant: "export_pause" });
    // A backup or upgrade holds the cell too, and ends by itself: a pause, not trouble.
    const maintained: Lifecycle = {
      state: "degraded",
      code: "CELL_PAUSED_FOR_HOLD",
      retryable: true,
    };
    assert.deepEqual(homeMode(maintained, account(), "known"), {
      kind: "home",
      variant: "hold_pause",
    });
    assert.deepEqual(homeMode(failing, account(), "known"), { kind: "home", variant: "trouble" });
  });

  it("says nothing about the account until it is read, and claims no state when it cannot be", () => {
    // Before the account is read, a reviewer's Home would look like an owner's, with Delete.
    assert.deepEqual(homeMode(READY, null, "loading"), { kind: "loading" });
    assert.deepEqual(homeMode(READY, null, "failed"), { kind: "home", variant: "unknown" });
    const unknown = statusCopy("unknown", false, null, clock, false);
    assert.equal(unknown.headline, "Your Evermatter");
    assert.deepEqual(planView("unknown", null, null, clock), {
      name: "Plan",
      meta: "not available right now",
      action: null,
      note: null,
    });
  });

  it("never shows the ready Home before the first payment", () => {
    const unpaid: Lifecycle = {
      state: "awaiting_payment",
      code: "PAYMENT_REQUIRED",
      retryable: false,
    };
    assert.deepEqual(homeMode(unpaid, account({ step: "subscribe" }), "known"), {
      kind: "subscribe",
    });
  });
});

describe("the subscribe view", () => {
  const usual = {
    total: { amount: "1500", currencyCode: "EUR" },
    billingCycle: { interval: "month", frequency: 1 },
  } as PaddlePricePreview;

  it("never quotes the usual price to an account that holds a friend offer", () => {
    const owner = account();
    const friend = account({
      plan: { ...owner.plan, friendPrice: { offered: true, applied: false, inviterName: "Alex" } },
    });

    const view = subscribeView(friend.plan.friendPrice, usual);

    assert.equal(showsUsualPrice(friend.plan.friendPrice), false);
    assert.doesNotMatch(view.line, /€15/);
    assert.match(view.line, /Alex’s friend price/);
    // The card leaves the amount to checkout, with no usual price struck beside it.
    assert.equal(view.friendCard?.was, null);
    assert.doesNotMatch(view.friendCard?.main ?? "", /€/);
    // Without an offer, the usual price is the line.
    assert.equal(showsUsualPrice(owner.plan.friendPrice), true);
    assert.match(subscribeView(owner.plan.friendPrice, usual).line, /€15 a month/);
  });

  it("leaves the price to checkout when the inviter's deleted account took their name", () => {
    // Deleting the inviter's account clears their name; checkout still applies the offer.
    const friend = account({
      plan: {
        ...account().plan,
        friendPrice: { offered: true, applied: false, inviterName: null },
      },
    });

    const view = subscribeView(friend.plan.friendPrice, usual);

    assert.equal(showsUsualPrice(friend.plan.friendPrice), false);
    assert.match(view.line, /^Paddle shows the price at checkout\./);
    assert.equal(view.friendCard, null);
  });
});

describe("the live line and the note count", () => {
  it("shows nothing, never zero, when the cell cannot answer", () => {
    const facts = activityFacts({ state: "unavailable", reason: "CELL_UNREACHABLE" }, NOW);
    assert.equal(liveLine(facts, [app()], NONE, clock), null);
    const status = statusCopy("on", false, facts, clock, false);
    assert.equal(status.statusLine, null);
  });

  it("draws no live line for an empty memory", () => {
    const facts = activityFacts(activity({ note_count: 0 }), NOW);
    assert.equal(liveLine(facts, [app()], NONE, clock), null);
    assert.equal(
      statusCopy("on", false, facts, clock, false).statusLine,
      "No notes yet · ask your assistant to remember something"
    );
  });

  it("names the newest event's client, action, count and age", () => {
    const facts = activityFacts(
      activity({
        events: [
          { client: "claude-code", action: "recalled", items: 4, at: "2026-10-12T09:59:48Z" },
          { client: "claude-ai", action: "saved", items: 1, at: "2026-10-12T09:58:00Z" },
        ],
      }),
      NOW
    );
    assert.equal(liveLine(facts, [], NONE, clock)?.text, "Claude Code recalled 4 notes · 12 s ago");
    assert.equal(
      statusCopy("on", false, facts, clock, true).statusLine,
      "11,402 notes · last saved 2 minutes ago"
    );
  });

  it("says when the memory last changed once, when the newest event is the last save", () => {
    const facts = activityFacts(
      activity({
        events: [
          { client: null, action: "saved", items: null, at: "2026-10-12T02:00:00Z" },
          { client: "claude-code", action: "recalled", items: 4, at: "2026-10-12T01:00:00Z" },
        ],
      }),
      NOW
    );
    assert.equal(liveLine(facts, [], NONE, clock)?.text, "Your app saved notes · 8 h ago");
    assert.equal(statusCopy("on", false, facts, clock, true).statusLine, "11,402 notes");
    // Without the live line on screen, the status line keeps the time.
    assert.equal(
      statusCopy("on", false, facts, clock, false).statusLine,
      "11,402 notes · last saved 8 h ago"
    );
  });

  it("does not invent a count the cell did not report", () => {
    const facts = activityFacts(
      activity({
        note_count: null,
        events: [{ client: null, action: "saved", items: null, at: "2026-10-12T09:59:00Z" }],
      }),
      NOW
    );
    assert.equal(liveLine(facts, [], NONE, clock)?.text, "Your app saved notes · 1 minute ago");
    // The live line carries the save, so the status line has nothing left to say.
    assert.equal(statusCopy("on", false, facts, clock, true).statusLine, null);
  });

  it("names the exact grant when two apps share a provider, without guessing a disconnected actor", () => {
    const one = app({ displayName: "First connection" });
    const two = app({
      id: "00000000-0000-4000-8000-000000000002",
      displayName: "Second connection",
    });
    const facts = activityFacts(
      activity({
        events: [
          {
            app_id: two.id,
            client: "claude-ai",
            action: "recalled",
            items: 2,
            at: "2026-10-12T09:59:48Z",
          },
        ],
      }),
      NOW
    );
    assert.equal(
      liveLine(facts, [one, two], NONE, clock)?.text,
      "Second connection recalled 2 notes · 12 s ago"
    );
    assert.equal(
      liveLine(facts, [one, two], new Set([two.id]), clock)?.text,
      "Claude recalled 2 notes · 12 s ago"
    );
    assert.equal(liveLine(facts, [one], NONE, clock)?.text, "Claude recalled 2 notes · 12 s ago");
  });

  it("times an event by the cell's clock when the browser's clock is wrong", () => {
    // The browser runs five minutes fast: the cell's answer said 10:00 when it read 10:05.
    const facts = activityFacts(
      activity({
        events: [{ client: "codex", action: "saved", items: 1, at: "2026-10-12T09:59:48Z" }],
      }),
      NOW + 300_000
    );
    const later = { now: NOW + 300_000, timeZone: "UTC" };
    assert.equal(liveLine(facts, [], NONE, later)?.text, "Codex saved a note · 12 s ago");
  });

  it("says since when nothing happened, after a cell restart", () => {
    const facts = activityFacts(activity({ events: [] }), NOW);
    assert.equal(
      liveLine(facts, [], NONE, clock)?.text,
      "On since 12 Oct, 08:00 · no assistant activity yet"
    );
    const read = activityFacts(activity({ events: [], home_reads: true }), NOW);
    assert.equal(liveLine(read, [], NONE, clock), null);
  });
});

describe("a Home without an app", () => {
  it("asks for the first app instead of saying that the memory is on", () => {
    const facts = activityFacts(activity({ note_count: 0 }), NOW);
    assert.deepEqual(statusCopy("on", false, facts, clock, false, true), {
      headline: "Connect your first app",
      statusLine: "Nothing saved yet",
    });
    assert.deepEqual(statusCopy("on", false, facts, clock, false), {
      headline: "Your memory is on",
      statusLine: "No notes yet · ask your assistant to remember something",
    });
  });
});

describe("a Home that can't reach Exomem", () => {
  const at = (time: string) => Date.parse(`2026-10-24T${time}:00Z`);

  it("drops numbers the cell has since withdrawn, and labels the page by its status read", () => {
    // 13:00 a live read; 14:01 the cell says Home's channel is off; 14:02 the status read fails.
    let kept = keepLiveRead(null, activity({ note_count: 12 }), at("13:00"));
    kept = keepLiveRead(
      kept,
      { state: "unavailable", reason: "HOME_CLIENT_DISABLED" },
      at("14:01")
    );
    const lost = lostRead(kept, at("14:01"), clock);
    assert.equal(lost.facts, null);
    assert.equal(lost.time, "14:01");
  });

  it("keeps the last numbers through an unreachable cell, labelled by the read they came from", () => {
    let kept = keepLiveRead(null, activity({ note_count: 12 }), at("13:00"));
    kept = keepLiveRead(kept, { state: "unavailable", reason: "CELL_UNREACHABLE" }, at("14:01"));
    const lost = lostRead(kept, at("14:01"), clock);
    assert.equal(lost.facts?.noteCount, 12);
    assert.equal(lost.time, "13:00");
  });
});

describe("the app rows", () => {
  it("says on which day the app last reached the Exomem, and nothing before its first call", () => {
    const meta = (lastUsedAt: string | null) => appMeta(app({ lastUsedAt }), clock, false, true);
    assert.equal(meta("2026-10-12T08:00:00Z"), "signed in · connected 5 October · used today");
    assert.equal(meta("2026-10-11T22:00:00Z"), "signed in · connected 5 October · used yesterday");
    assert.equal(meta("2026-10-10T12:00:00Z"), "signed in · connected 5 October · used 10 October");
    assert.equal(meta(null), "signed in · connected 5 October");
  });

  it("says since when a signed-in app has been quiet for three days, counted in hours", () => {
    const meta = (lastUsedAt: string) => appMeta(app({ lastUsedAt }), clock, false, true);
    // Friday 10:00:01 to Monday 10:00 is three calendar days but not three days of silence.
    assert.equal(meta("2026-10-09T10:00:01Z"), "signed in · connected 5 October · used 9 October");
    assert.equal(
      meta("2026-10-09T10:00:00Z"),
      "signed in · connected 5 October · not used since 9 October" +
        " · reconnect it in the app if that’s unexpected"
    );
  });

  it("says nothing of silence while the cell serves no calls", () => {
    // A paused or suspended cell refuses every call before its use is recorded.
    const paused = appMeta(app({ lastUsedAt: "2026-10-01T09:00:00Z" }), clock, false, false);
    assert.equal(paused, "signed in · connected 5 October · used 1 October");
  });

  it("calls only a signed-in app quiet", () => {
    const out = app({
      lastUsedAt: "2026-10-01T09:00:00Z",
      session: { state: "signed_out", since: "2026-10-09T15:00:00Z" },
    });
    assert.equal(
      appMeta(out, clock, false, true),
      "signed out since 9 October · open Claude and connect again"
    );
    const unknown = app({
      lastUsedAt: "2026-10-01T09:00:00Z",
      session: { state: "unknown", since: null },
    });
    assert.equal(
      appMeta(unknown, clock, false, true),
      "sign-in unknown · connected 5 October · used 1 October"
    );
  });

  it("counts the day in the reader's zone, not the server's", () => {
    // 10:00 UTC on 12 October is 23:00 in Auckland, where 12:00 UTC on 11 October
    // was already 01:00 on 12 October.
    const auckland = { now: NOW, timeZone: "Pacific/Auckland" };
    const used = app({ lastUsedAt: "2026-10-11T12:00:00Z" });
    assert.equal(
      appMeta(used, auckland, false, true),
      "signed in · connected 5 October · used today"
    );
    assert.equal(
      appMeta(used, clock, false, true),
      "signed in · connected 5 October · used yesterday"
    );
  });

  it("says an app connected just now, while a reviewer's row keeps the date", () => {
    const fresh = app({ connectedAt: "2026-10-12T09:59:30Z" });
    assert.equal(appMeta(fresh, clock, false, true), "signed in · connected just now");
    assert.equal(
      appMeta(fresh, clock, true, true),
      "signed in · connected 12 October · during review"
    );
  });

  it("leads a signed-out app with when it lost access and what reconnecting takes", () => {
    const out = app({
      session: { state: "signed_out", since: "2026-10-09T15:00:00Z" },
    });
    assert.equal(
      appMeta(out, clock, false, true),
      "signed out since 9 October · open Claude and connect again"
    );
    const withoutDay = app({ session: { state: "signed_out", since: null } });
    assert.equal(
      appMeta(withoutDay, clock, false, true),
      "signed out · open Claude and connect again"
    );
  });

  it("keeps the self-declared-name marker and access destination on a signed-out row", () => {
    const out = app({
      session: { state: "signed_out", since: "2026-10-09T15:00:00Z" },
      displayName: "My App",
      displayNameSource: "client_metadata",
      kind: "web",
      redirectHosts: ["app.example.com"],
    });
    assert.equal(
      appMeta(out, clock, false, true),
      "signed out since 9 October · open My App and connect again" +
        " · name from the app · sends access to app.example.com"
    );
  });

  it("shows an unreadable sign-in state as unknown, never as signed in", () => {
    const unknown = app({ session: { state: "unknown", since: null } });
    const meta = appMeta(unknown, clock, false, true);
    assert.match(meta, /^sign-in unknown · connected 5 October/);
    assert.doesNotMatch(meta, /signed in/);
  });
});

describe("an app under its sign", () => {
  it("says the day of the last use, and nothing when no use is recorded", () => {
    assert.equal(appState(app({ lastUsedAt: "2026-10-12T09:00:00Z" }), clock), "today");
    assert.equal(appState(app(), clock), null);
  });

  it("says signed out before anything about its use", () => {
    const out = app({
      session: { state: "signed_out", since: null },
      lastUsedAt: "2026-10-12T09:00:00Z",
    });
    assert.equal(appState(out, clock), "signed out");
  });

  it("asks to connect a signed-out app again, unless it came back under the same name", () => {
    const out = app({ id: "old", session: { state: "signed_out", since: null } });
    assert.equal(signedOutApp([app({ id: "other", displayName: "ChatGPT" }), out]), out);
    assert.equal(signedOutApp([out, app({ id: "new" })]), null);
    const itself = { platform: null, displayNameSource: "client_metadata" } as const;
    assert.equal(signedOutApp([out, app({ id: "stranger", ...itself })]), out);
    assert.equal(signedOutApp([app({ ...out, ...itself }), app({ id: "new", ...itself })]), null);
    // Its platform is checked, so it is the known app, also under a name from its own metadata.
    const known = app({ id: "new", displayNameSource: "client_metadata" });
    assert.equal(signedOutApp([out, known]), null);
    assert.equal(signedOutApp([app()]), null);
  });

  it("lists one entry for an app that is signed out more than once, and every one in use", () => {
    const out = (id: string, lastAuthorizedAt: string, more: Partial<HomeApp> = {}) =>
      app({ id, lastAuthorizedAt, session: { state: "signed_out", since: null }, ...more });
    const old = out("a", "2026-09-01T10:00:00Z");
    const newer = out("b", "2026-09-05T10:00:00Z");
    const other = out("c", "2026-09-01T10:00:00Z", { displayName: "ChatGPT" });
    assert.deepEqual(withoutLeftovers([old, newer, other]), [newer, other]);
    // An app that signed in again by its first registration keeps the day of that one.
    const again = {
      ...old,
      lastAuthorizedAt: "2026-11-20T10:00:00Z",
      connectedAt: "2026-08-01T10:00:00Z",
    };
    assert.deepEqual(withoutLeftovers([again, newer]), [again]);
    // A day that cannot be read hides nothing.
    const unread = { ...newer, lastAuthorizedAt: "" };
    assert.deepEqual(withoutLeftovers([old, unread]), [old, unread]);
    // Two entries of the same moment leave one, not none.
    assert.deepEqual(withoutLeftovers([old, { ...old, id: "z" }]), [{ ...old, id: "z" }]);
    const [here, there] = [app({ id: "here" }), app({ id: "there" })];
    assert.deepEqual(withoutLeftovers([here, newer, there]), [here, there]);
    const unknown = app({ id: "u", session: { state: "unknown", since: null } });
    assert.deepEqual(withoutLeftovers([unknown, newer]), [unknown]);
    const itself = { platform: null, displayNameSource: "client_metadata" } as const;
    const stranger = out("s", "2026-10-01T10:00:00Z", itself);
    assert.deepEqual(withoutLeftovers([old, stranger]), [old, stranger]);
  });
});

describe("notices and the account banner", () => {
  const disk = (used: number) =>
    storageView(
      {
        state: "known",
        used_bytes: used,
        filesystem_bytes: 10_000_000_000,
        observed_at: "2026-10-12T03:00:00Z",
      },
      clock
    );

  it("warns at 80% and marks a full disk without offering an unavailable purchase", () => {
    assert.deepEqual(
      notices("on", account(), disk(7_900_000_000), true, false).map((notice) => notice.key),
      []
    );
    const filling = notices("on", account(), disk(8_500_000_000), true, false);
    assert.equal(filling[0]?.text, "Storage is 85% full.");
    assert.deepEqual(filling[0]?.actions, []);
    // A disk with room left never reads as 100% full.
    const nearly = notices("on", account(), disk(9_996_000_000), true, false);
    assert.equal(nearly[0]?.text, "Storage is 99% full.");
    const full = notices("on", account(), disk(10_000_000_000), true, false);
    assert.equal(full[0]?.attention, true);
    assert.equal(full[0]?.text, "Storage is full. Nothing new is saved.");
    assert.deepEqual(full[0]?.actions, []);
  });

  for (const used of [8_500_000_000, 10_000_000_000]) {
    it(`offers manual storage from the warning at ${used} bytes when purchases are available`, () => {
      const [warning] = notices("on", account(), disk(used), true, true);
      assert.deepEqual(warning?.actions, ["storage"]);
    });
  }

  it("shows the support reference with a way to copy it when the cell has trouble", () => {
    const [trouble] = notices("trouble", account(), { state: "unknown" }, true, false);
    assert.match(trouble?.text ?? "", /Support reference: EX-7Q4M\./);
    assert.deepEqual(trouble?.actions, ["copy_reference", "status_page"]);
  });

  it("always links the status page from the trouble notice, even without a support reference", () => {
    const [trouble] = notices("trouble", null, { state: "unknown" }, true, false);
    assert.deepEqual(trouble?.actions, ["status_page"]);
  });

  // A start has no deadline and no fault code, so Home cannot know that it ends well.
  it("promises neither a moment nor the data while a memory starts again", () => {
    const { headline, statusLine } = statusCopy("returning", false, null, clock, false);
    assert.equal(headline, "Your Evermatter is coming back");
    assert.equal(statusLine, "It is starting again. This usually takes a few minutes.");
    const [notice] = notices("returning", account(), { state: "unknown" }, true, false);
    assert.match(notice?.text ?? "", /Support reference: EX-7Q4M\./);
    assert.deepEqual(notice?.actions, ["check_again", "copy_reference", "status_page"]);
  });

  it("keeps the account's banner while a memory starts again", () => {
    const billing = {
      source: "paddle",
      checkoutAvailable: true,
      portalAvailable: true,
    } as HomeBilling;
    const ended = account({
      step: "ended",
      keptUntil: { value: "2026-11-05T09:00:00Z", reason: null },
    });
    assert.deepEqual(
      banner("returning", ended, billing, clock, true),
      banner("ended", ended, billing, clock, true)
    );
    assert.match(banner("returning", ended, billing, clock, true)?.text ?? "", /Kept until/);
    const failed = account({ step: "connect-read-only" });
    assert.equal(banner("returning", failed, billing, clock, true)?.action, "fix_billing");
    assert.equal(banner("returning", account(), billing, clock, true), null);
  });

  it("drops a read-only end date it cannot know instead of guessing one", () => {
    const known = banner(
      "readonly",
      account({ readOnlyUntil: { value: "2026-10-25T09:00:00Z", reason: null } }),
      null,
      clock,
      true
    );
    assert.equal(
      known?.text,
      "Payment failed. Nothing new is saved. Paddle tries again until 25 October."
    );
    const unknown = banner(
      "readonly",
      account({ readOnlyUntil: { value: null, reason: "dunning_window_unconfigured" } }),
      null,
      clock,
      true
    );
    assert.equal(unknown?.text, "Payment failed. Nothing new is saved.");
  });

  it("offers Resubscribe only when checkout can take it", () => {
    const ended = account({
      step: "ended",
      keptUntil: { value: "2026-11-10T09:00:00Z", reason: null },
    });
    const closed = {
      source: "paddle",
      state: "cancelled",
      checkoutAvailable: false,
      placeReleased: false,
      confirmingTransactionId: null,
      portalAvailable: true,
    } as const;
    assert.equal(banner("ended", ended, closed, clock, true)?.action, null);
    assert.equal(
      banner("ended", ended, { ...closed, checkoutAvailable: true }, clock, true)?.action,
      "resubscribe"
    );
  });

  it("does not ask an ended owner to resubscribe when no checkout can start", () => {
    const kept = account({
      step: "ended",
      keptUntil: { value: "2026-11-10T09:00:00Z", reason: null },
    });
    assert.equal(
      banner("ended", kept, null, clock, false)?.text,
      "Your memory is read-only and kept until 10 November."
    );
    assert.equal(
      banner("ended", kept, null, clock, true)?.text,
      "Your memory is read-only and kept until 10 November. Export it any time before then."
    );
    const undated = account({ step: "ended", keptUntil: { value: null, reason: "not_reported" } });
    assert.equal(banner("ended", undated, null, clock, true)?.text, "Your memory is read-only.");
  });

  it("offers the export beside a memory that is ended or suspended, where there is one", () => {
    const exports = (variant: HomeVariant, offered: boolean) =>
      banner(variant, account(), null, clock, offered)?.exports;
    for (const variant of ["ended", "suspended"] as const) {
      assert.equal(exports(variant, true), true, variant);
      assert.equal(exports(variant, false), false, variant);
      assert.doesNotMatch(banner(variant, account(), null, clock, false)!.text, /export/i);
    }
    for (const variant of ["paused", "readonly"] as const)
      assert.equal(exports(variant, true), false, variant);
  });

  it("dates an ended plan from the cancellation, in the reader's zone, and drops a date it does not know", () => {
    const endedOn = account({
      step: "ended",
      endedAt: { value: "2026-10-11T23:30:00Z", reason: null },
    });
    assert.equal(planView("ended", endedOn, null, clock).meta, "ended 11 October");
    assert.equal(
      planView("ended", endedOn, null, { now: NOW, timeZone: "Europe/Tallinn" }).meta,
      "ended 12 October"
    );
    const undated = account({ step: "ended", endedAt: { value: null, reason: "not_reported" } });
    assert.equal(planView("ended", undated, null, clock).meta, "ended");
  });

  it("sends an ended owner to support for a copy, not to an export, while Home offers none", () => {
    const ended = account({
      step: "ended",
      keptUntil: { value: "2026-11-10T09:00:00Z", reason: null },
    });
    const open = {
      source: "paddle",
      state: "cancelled",
      checkoutAvailable: true,
      placeReleased: false,
      confirmingTransactionId: null,
      portalAvailable: true,
    } as const;
    assert.equal(
      banner("ended", ended, open, clock, false)?.text,
      "Kept until 10 November. Resubscribe to get it all back."
    );
    const [copy] = notices("ended", ended, { state: "unknown" }, false, false);
    assert.equal(copy?.text, "For a copy of your memory, write to support and quote EX-7Q4M.");
    assert.deepEqual(copy?.actions, ["support"]);
    assert.deepEqual(notices("ended", ended, { state: "unknown" }, true, false), []);
  });

  it("gives a reviewer the access end date and no billing", () => {
    const reviewer = account({
      kind: "reviewer",
      plan: { ...account().plan, source: "complimentary" },
      reviewerEndsAt: { value: "2026-11-11T09:00:00Z", reason: null },
    });
    assert.match(banner("on", reviewer, null, clock, true)?.text ?? "", /ends on 11 November\./);
    const plan = planView("on", reviewer, null, clock);
    assert.equal(plan?.meta, "complimentary · ends 11 November");
    assert.equal(plan?.action, null);
  });
});

describe("plan and storage", () => {
  const portal = {
    source: "paddle",
    state: "active",
    checkoutAvailable: false,
    placeReleased: false,
    confirmingTransactionId: null,
    portalAvailable: true,
  } as const;

  it("reads the plan name and next payment from the stored subscription", () => {
    const plan = planView("on", account(), portal, clock);
    assert.equal(plan?.name, "Exomem · monthly");
    assert.equal(plan?.meta, "next payment 31 October");
    assert.deepEqual(plan?.action, { label: "Manage billing", kind: "portal" });
  });

  it("shows the next payment's amount, and no number when it is unknown", () => {
    const paying = (amount: string, currencyCode: string) =>
      account({ nextPaymentAmount: { value: { amount, currencyCode }, reason: null } });
    assert.equal(
      planView("on", paying("1000", "EUR"), portal, clock).meta,
      "€10 · next payment 31 October"
    );
    assert.equal(
      planView("on", paying("1050", "EUR"), portal, clock).meta,
      "€10.50 · next payment 31 October"
    );
    // Paddle did not answer: the row keeps its date and shows no amount, never zero.
    const unavailable = account({ nextPaymentAmount: { value: null, reason: "unavailable" } });
    assert.equal(planView("on", unavailable, portal, clock).meta, "next payment 31 October");
  });

  it("shows no amount when the next payment has no date", () => {
    // A cancellation scheduled in the portal clears the date before a cached amount expires.
    const undated = account({
      nextPaymentAt: { value: null, reason: "not_reported" },
      nextPaymentAmount: { value: { amount: "1000", currencyCode: "EUR" }, reason: null },
    });
    assert.equal(planView("on", undated, portal, clock).meta, "next payment not reported yet");
  });

  it("says when a cancelled plan ends, with no amount, while it still runs", () => {
    const cancelled = account({
      nextPaymentAt: { value: null, reason: "ending" },
      nextPaymentAmount: { value: null, reason: "ending" },
      endsAt: { value: "2026-10-31T09:00:00Z", reason: null },
    });
    const plan = planView("on", cancelled, portal, clock);
    assert.equal(plan.name, "Exomem · monthly");
    assert.equal(plan.meta, "ends 31 October");
    assert.equal(
      planView("readonly", cancelled, portal, clock).meta,
      "payment failed · retrying · ends 31 October"
    );
    assert.equal(planView("readonly", account(), portal, clock).meta, "payment failed · retrying");
    assert.deepEqual(plan.action, { label: "Manage billing", kind: "portal" });
  });

  it("names the friend price and its inviter when the discount applies", () => {
    const plan = planView(
      "on",
      account({
        plan: {
          ...account().plan,
          friendPrice: { offered: true, applied: true, inviterName: "Alex" },
        },
      }),
      portal,
      clock
    );
    assert.equal(plan?.name, "Exomem · monthly · friend price");
    assert.equal(plan?.meta, "from Alex’s invitation · next payment 31 October");
    const withAmount = planView(
      "on",
      account({
        plan: {
          ...account().plan,
          friendPrice: { offered: true, applied: true, inviterName: "Alex" },
        },
        nextPaymentAmount: { value: { amount: "850", currencyCode: "EUR" }, reason: null },
      }),
      portal,
      clock
    );
    assert.equal(withAmount.meta, "€8.50 · from Alex’s invitation · next payment 31 October");
  });

  it("says a next payment was not reported rather than leaving a blank date", () => {
    const plan = planView(
      "on",
      account({ nextPaymentAt: { value: null, reason: "not_reported" } }),
      portal,
      clock
    );
    assert.equal(plan?.meta, "next payment not reported yet");
  });

  it("shows storage as unknown, with no bar, until cellctl has measured it", () => {
    assert.deepEqual(storageView({ state: "unknown" }, clock), { state: "unknown" });
    assert.deepEqual(storageView(null, clock), { state: "unknown" });
  });

  it("measures the real disk in decimal gigabytes, with the time it was read", () => {
    const view = storageView(
      {
        state: "known",
        used_bytes: 1_234_000_000,
        filesystem_bytes: 10_737_418_240,
        observed_at: "2026-10-12T03:00:00Z",
      },
      clock
    );
    assert.equal(view.state === "known" && view.line, "1.2 of 10.7 GB");
    assert.equal(view.state === "known" && view.measured, "measured 12 Oct, 03:00");
  });

  const media = {
    observed_at: "2026-10-12T04:00:00Z",
    vault: { state: "known", used_bytes: 1_234_000_000, limit_bytes: 10_737_418_240 },
    media: { state: "known", used_bytes: 35_000_000_000, limit_bytes: 100_000_000_000 },
  } as const;

  it("shows a media-store cell's vault against the volume and its media against the allowance", () => {
    const view = storageView(
      {
        state: "known",
        used_bytes: 9_000_000_000,
        filesystem_bytes: 10_737_418_240,
        observed_at: "2026-10-12T03:00:00Z",
        media,
      },
      clock
    );
    assert.equal(view.state, "split");
    if (view.state !== "split") return;
    assert.equal(view.vault.state === "known" && view.vault.line, "1.2 of 10.7 GB");
    assert.equal(view.media.state === "known" && view.media.line, "35 of 100 GB");
    assert.equal(view.measured, "measured 12 Oct, 04:00");
  });

  it("keeps the media figures when Home reads the status response, and drops none of the whole-volume ones", () => {
    const sent = JSON.parse(
      JSON.stringify({
        state: "known",
        used_bytes: 9_000_000_000,
        filesystem_bytes: 10_737_418_240,
        observed_at: "2026-10-12T03:00:00Z",
        media,
      })
    );
    assert.deepEqual(parseStorage(sent), sent);
    assert.equal(storageView(parseStorage(sent), clock).state, "split");
    // A media pair Home cannot read is not shown as one whole disk.
    assert.equal(parseStorage({ ...sent, media: { ...media, vault: { state: "known" } } }), null);
    const bare = {
      state: "known",
      used_bytes: 9_000_000_000,
      filesystem_bytes: 10_737_418_240,
      observed_at: "2026-10-12T03:00:00Z",
    };
    assert.deepEqual(parseStorage(bare), bare);
  });

  it("shows an unreadable figure as unknown beside the one that was read, never as zero", () => {
    const view = storageView(
      { state: "unknown", media: { ...media, media: { state: "unknown" } } },
      clock
    );
    assert.equal(view.state, "split");
    if (view.state !== "split") return;
    assert.deepEqual(view.media, { state: "unknown" });
    assert.equal(view.vault.state, "known");
  });

  it("shows a media allowance of zero as zero, and only an unread one as unknown", () => {
    const none = { state: "known", used_bytes: 0, limit_bytes: 0 } as const;
    const sent = JSON.parse(JSON.stringify({ state: "unknown", media: { ...media, media: none } }));
    assert.deepEqual(parseStorage(sent), sent);
    const view = storageView(parseStorage(sent), clock);
    assert.equal(view.state, "split");
    if (view.state !== "split") return;
    assert.deepEqual(view.media, { state: "known", line: "0 of 0 GB", total: "0", fraction: 0 });
  });

  it("still warns that the volume is filling from the vault figure of a media-store cell", () => {
    const view = storageView(
      {
        state: "unknown",
        media: {
          ...media,
          vault: { state: "known", used_bytes: 9_000_000_000, limit_bytes: 10_000_000_000 },
        },
      },
      clock
    );
    assert.deepEqual(
      notices("on", account(), view, true, false).map((notice) => notice.key),
      ["filling"]
    );
    const unknownVault = storageView(
      { state: "unknown", media: { ...media, vault: { state: "unknown" } } },
      clock
    );
    assert.deepEqual(notices("on", account(), unknownVault, true, false), []);
  });
});

describe("the export row", () => {
  const base = {
    export_id: "00000000-0000-4000-8000-0000000000aa",
    requested_at: "2026-10-12T09:00:00Z",
  };

  it("says the assistants pause only when the export stops a cell that serves them", () => {
    const running = exportView({ state: "none", pauses_assistants: true }, clock);
    const stopped = exportView({ state: "none", pauses_assistants: false }, clock);
    assert.equal(running.description, "Your assistants pause for a few minutes.");
    assert.equal(stopped.description, null);
    const packing = exportView({ state: "packing", ...base, pauses_assistants: true }, clock);
    // The packing status carries the pause once the export has started.
    assert.equal(packing.description, stopped.description);
    assert.equal(
      packing.detail?.text,
      "Packing your notes and files… Your assistants are back in a few minutes. We’ll email you when it’s ready."
    );
    assert.equal(packing.busy, true);
  });

  it("computes how long a ready export is kept from its own times", () => {
    const ready = exportView(
      {
        state: "ready",
        ...base,
        ready_at: "2026-10-12T09:30:00Z",
        expires_at: "2026-10-14T09:30:00Z",
        archive_bytes: 1024,
        pauses_assistants: false,
      } as HomeExport,
      clock
    );
    assert.equal(ready.detail?.text, "kept 2 days, until 14 Oct, 09:30");
  });

  it("says a failed export did not finish in plain words, not its error code", () => {
    const failed = exportView(
      { state: "failed", ...base, error_code: "EXPORT_TOO_LARGE", pauses_assistants: false },
      clock
    );
    assert.deepEqual(failed.detail, {
      kind: "failed",
      text: "The export didn’t finish. Your notes are unchanged.",
    });
  });

  it("names the fix when folders that differ only by case stop the export", () => {
    const failed = exportView(
      { state: "failed", ...base, error_code: "CASE_COLLISION", pauses_assistants: false },
      clock
    );
    assert.deepEqual(failed.detail, {
      kind: "failed",
      text: "The export stopped: some file or folder names differ only by capital letters. Ask your assistant to merge them, then try again.",
    });
  });

  it("says when an expired export was deleted, and only when the server knows", () => {
    const expired = (expires_at: string | null) =>
      exportView(
        { state: "expired", ...base, expires_at, pauses_assistants: false } as HomeExport,
        clock
      ).detail?.text;
    assert.equal(
      expired("2026-10-11T14:20:00Z"),
      "Your last export was deleted on 11 October at 14:20. Export again any time."
    );
    assert.equal(expired(null), "Your last export was deleted. Export again any time.");
  });
});

describe("the export predecessor", () => {
  const openId = "00000000-0000-4000-8000-0000000000bb";
  const protectedExport = {
    export_id: openId,
    requested_at: "2026-10-12T09:00:00Z",
    pauses_assistants: false,
    format: CLOUD_ENCRYPTED_EXPORT_FORMAT,
    new_export_supersedes: openId,
  } as const;

  it("names an expired protected export as predecessor without asking", () => {
    // The expired export is already deleted, so the click is consent.
    const expired: HomeExport = { ...protectedExport, state: "expired", expires_at: null };
    assert.deepEqual(exportPredecessor(expired), {
      kind: "supersede",
      id: openId,
    });
  });

  it("asks before replacing a protected export that is still packing", () => {
    assert.deepEqual(exportPredecessor({ ...protectedExport, state: "packing" }), {
      kind: "ask",
      id: openId,
    });
  });

  it("asks before replacing a ready protected export", () => {
    const ready: HomeExport = {
      ...protectedExport,
      state: "ready",
      ready_at: "2026-10-12T09:30:00Z",
      expires_at: "2026-10-14T09:30:00Z",
      archive_bytes: 1024,
      archive_sha256: "b".repeat(64),
    };
    assert.deepEqual(exportPredecessor(ready), {
      kind: "ask",
      id: openId,
    });
  });

  it("asks before replacing a failed protected export", () => {
    const failed: HomeExport = {
      ...protectedExport,
      state: "failed",
      error_code: "EXPORT_FAILED",
    };
    assert.deepEqual(exportPredecessor(failed), {
      kind: "ask",
      id: openId,
    });
  });

  it("needs no predecessor when the server names none", () => {
    assert.deepEqual(exportPredecessor(null), { kind: "none" });
    assert.deepEqual(exportPredecessor({ state: "none", pauses_assistants: false }), {
      kind: "none",
    });
  });

  it("needs no predecessor for a protected export whose open request the server does not name", () => {
    const stale: HomeExport = {
      export_id: openId,
      requested_at: "2026-10-12T09:00:00Z",
      state: "packing",
      pauses_assistants: false,
      format: CLOUD_ENCRYPTED_EXPORT_FORMAT,
    };
    assert.deepEqual(exportPredecessor(stale), { kind: "none" });
  });
});

describe("involvement levels", () => {
  it("offers no switch when the cell cannot answer, and says why", () => {
    const view = levelsView({ state: "unavailable", reason: "CELL_STOPPED" });
    assert.deepEqual(view, {
      state: "unavailable",
      text: "Levels can’t be read while your Evermatter is stopped.",
    });
    assert.deepEqual(levelsView({ state: "unavailable", reason: "CELL_NOT_READY" }), {
      state: "unavailable",
      text: "Levels can’t be read right now.",
    });
  });

  it("locks the switch while read-only", () => {
    const view = levelsView({
      state: "live",
      revision: "7",
      writable: false,
      locked_by: "read_only",
      levels: { coding: { level: "balanced" }, conversation: { level: "maximal" } },
    });
    assert.ok(view.state === "live" && view.lockedText);
  });

  it("leaves the section out while the Home channel is not released", () => {
    assert.deepEqual(levelsView("not_released"), { state: "hidden" });
  });

  it("lists under each level the connected apps it applies to, not a disconnected one", () => {
    const apps = [
      app({ id: "a", displayName: "Claude", context: "conversation" }),
      app({ id: "b", displayName: "Claude Code", context: "coding" }),
      app({ id: "c", displayName: "ChatGPT", context: "conversation" }),
    ];
    assert.deepEqual(appsByContext(apps, new Set(["c"])), {
      conversation: ["Claude"],
      coding: ["Claude Code"],
    });
  });
});

describe("the deletion link's lifetime", () => {
  it("counts the minutes between two server times, not from the browser's clock", () => {
    // The server's Date header has whole seconds; the expiry was set a moment before it.
    assert.equal(
      deletionLinkMinutes("2026-10-12T10:14:59.400Z", "Mon, 12 Oct 2026 10:00:00 GMT"),
      15
    );
    assert.equal(deletionLinkMinutes("2026-10-12T10:01:00Z", "Mon, 12 Oct 2026 10:00:00 GMT"), 1);
    assert.equal(deletionLinkMinutes("2026-10-12T10:15:00Z", null), null);
  });
});

// The consent page labels a name by the same rule (displayNameClaimedByApp).
describe("a connected app's name", () => {
  it("labels only a name the app gave itself, a local app's included", () => {
    const local = { kind: "local" as const, platform: null, redirectHosts: ["127.0.0.1"] };
    assert.equal(
      appMeta(
        app({ ...local, displayName: "Claude Code", displayNameSource: "client_metadata" }),
        clock,
        false,
        true
      ),
      "signed in · connected 5 October · name from the app · sends access to this computer"
    );
    // A local app that declared no name is shown by its host, which is no claim.
    assert.equal(
      appMeta(
        app({ ...local, displayName: "127.0.0.1", displayNameSource: "redirect_host" }),
        clock,
        false,
        true
      ),
      "signed in · connected 5 October"
    );
    assert.equal(
      appMeta(app({ displayNameSource: "operator" }), clock, false, true),
      "signed in · connected 5 October"
    );
  });

  it("gives a letter only to a product or a name that we vouch for", () => {
    const stranger = { platform: null, displayName: "Claude" };
    assert.equal(appGlyph(app()), "C");
    assert.equal(appGlyph(app({ platform: "openai", displayName: "ChatGPT" })), "G");
    assert.equal(
      appGlyph(app({ platform: null, displayName: "Notes", displayNameSource: "operator" })),
      "N"
    );
    for (const displayNameSource of [
      "client_metadata",
      "redirect_scheme",
      "redirect_host",
    ] as const)
      assert.equal(appGlyph(app({ ...stranger, displayNameSource })), "MCP", displayNameSource);
    assert.equal(
      appGlyph(app({ ...stranger, kind: "local", displayNameSource: "client_metadata" })),
      ">_"
    );
  });

  // As the consent page says it (destinationCopy): a scheme must not read as a web address.
  it("says of a scheme that it is one, beside a host that is none", () => {
    const claimed = { displayName: "Notes", displayNameSource: "client_metadata" as const };
    assert.equal(
      appMeta(
        app({ ...claimed, redirectHosts: ["claude.ai"], redirectSchemes: ["claude.ai"] }),
        clock,
        false,
        true
      ),
      "signed in · connected 5 October · name from the app" +
        " · sends access to an app on this device (scheme “claude.ai:”)"
    );
    assert.equal(
      appMeta(
        app({
          ...claimed,
          redirectHosts: ["app.example.com", "xnotes"],
          redirectSchemes: ["xnotes"],
        }),
        clock,
        false,
        true
      ),
      "signed in · connected 5 October · name from the app" +
        " · sends access to app.example.com, an app on this device (scheme “xnotes:”)"
    );
  });
});

describe("what's new", () => {
  type Note = { title: string | null; text: string; group?: string };
  const live = (releases: { version: string; released_on: string; notes: Note[] }[]) =>
    ({ state: "live", version: "1.3.0", releases }) as const;
  const note = (text: string, title: string | null = null): Note => ({ title, text });

  it("lists every change by title, newest day first, keeping a note without a title", () => {
    const view = whatsNewView(
      live([
        {
          version: "1.3.0",
          released_on: "2026-10-09",
          notes: [note("Search finds more.", "Better search")],
        },
        { version: "1.2.1", released_on: "2026-10-09", notes: [note("Saves no longer stall.")] },
        {
          version: "1.2.0",
          released_on: "2026-10-08",
          notes: [note("Faster saves.", "Faster saves"), note("Fewer retries.", "Fewer retries")],
        },
      ]),
      clock
    );
    assert.equal(view?.days, "8 – 9 Oct");
    assert.deepEqual(
      view?.items.map(({ title, text }) => ({ title, text })),
      [
        { title: "Better search", text: "Search finds more." },
        { title: null, text: "Saves no longer stall." },
        { title: "Faster saves", text: "Faster saves." },
        { title: "Fewer retries", text: "Fewer retries." },
      ]
    );
    assert.equal(new Set(view?.items.map((item) => item.key)).size, 4);
    assert.deepEqual(view?.folds, []);
  });

  it("folds every day after the newest two into one row that counts its changes", () => {
    const view = whatsNewView(
      live([
        { version: "1.4.0", released_on: "2026-10-09", notes: [note("A.", "A")] },
        { version: "1.3.0", released_on: "2026-10-05", notes: [note("B.", "B")] },
        { version: "1.2.0", released_on: "2026-10-01", notes: [note("C.", "C"), note("D.", "D")] },
        { version: "1.1.0", released_on: "2025-12-30", notes: [note("E.", "E")] },
      ]),
      clock
    );
    assert.deepEqual(
      view?.items.map((item) => item.title),
      ["A", "B"]
    );
    // An older year names its year.
    assert.equal(view?.folds[0]?.label, "3 more · 30 Dec 2025 – 1 Oct");
    assert.deepEqual(
      view?.folds[0]?.items.map((item) => item.title),
      ["C", "D", "E"]
    );
  });

  it("orders days by date, so a backported release cannot turn the range around", () => {
    const view = whatsNewView(
      live([
        { version: "1.3.0", released_on: "2026-10-05", notes: [note("A.")] },
        { version: "1.2.1", released_on: "2026-10-09", notes: [note("B.")] },
      ]),
      clock
    );
    assert.equal(view?.days, "5 – 9 Oct");
  });

  const of = (group: string, ...titles: string[]): Note[] =>
    titles.map((title) => ({ title, text: `${title}.`, group }));

  it("keeps the newest four changes open, puts the rest behind their groups, and the fixes last", () => {
    const view = whatsNewView(
      live([
        {
          version: "1.3.0",
          released_on: "2026-10-09",
          notes: [
            ...of("fix", "Fix 1"),
            ...of("save", "Save 1"),
            ...of("find", "Find 1", "Find 2"),
          ],
        },
        {
          version: "1.2.0",
          released_on: "2026-10-01",
          notes: [
            ...of("lists", "List 1"),
            ...of("save", "Save 2"),
            ...of("find", "Find 3", "Find 4"),
            ...of("fix", "Fix 2"),
            ...of("a group from later", "Later"),
            note("Written before groups.", "Old"),
          ],
        },
      ]),
      clock
    );
    assert.deepEqual(
      view?.items.map((item) => item.title),
      ["Save 1", "Find 1", "Find 2", "List 1"]
    );
    assert.deepEqual(
      view?.folds.map(({ label, count, items }) => [label, count, items.map((item) => item.title)]),
      [
        ["Finding things", "2", ["Find 3", "Find 4"]],
        ["Saving and editing", "1", ["Save 2"]],
        ["Other changes", "2", ["Later", "Old"]],
        ["Smaller fixes", "2", ["Fix 1", "Fix 2"]],
      ]
    );
    const keys = view && [view.items, ...view.folds.map(({ items }) => items)].flat();
    assert.equal(new Set(keys?.map(({ key }) => key)).size, 11);
  });

  it("opens every change when there are six or fewer, and still folds the fixes", () => {
    const view = whatsNewView(
      live([
        {
          version: "1.3.0",
          released_on: "2026-10-09",
          notes: [...of("find", "A", "B", "C"), ...of("fix", "Fix"), ...of("save", "D", "E", "F")],
        },
      ]),
      clock
    );
    assert.deepEqual(
      view?.items.map((item) => item.title),
      ["A", "B", "C", "D", "E", "F"]
    );
    assert.deepEqual(
      view?.folds.map(({ label, count }) => [label, count]),
      [["Smaller fixes", "1"]]
    );
  });

  it("opens the fixes of an update that brings nothing else", () => {
    const fixes = (...titles: string[]) => {
      const notes = of("fix", ...titles);
      const view = whatsNewView(
        live([{ version: "1.3.0", released_on: "2026-10-09", notes }]),
        clock
      );
      return [
        view?.items.map((item) => item.title),
        view?.folds.map(({ label, count }) => [label, count]),
      ];
    };
    assert.deepEqual(fixes("A"), [["A"], []]);
    assert.deepEqual(fixes("A", "B", "C", "D", "E", "F", "G"), [
      ["A", "B", "C", "D"],
      [["Smaller fixes", "3"]],
    ]);
  });

  it("names a single day once", () => {
    const view = whatsNewView(
      live([{ version: "1.3.0", released_on: "2026-10-09", notes: [note("Search finds more.")] }]),
      clock
    );
    assert.equal(view?.days, "9 October");
  });

  it("draws no section before the read, while unreleased, when unavailable, or with no release", () => {
    assert.equal(whatsNewView(null, clock), null);
    assert.equal(whatsNewView("not_released", clock), null);
    assert.equal(whatsNewView({ state: "unavailable", reason: "CELL_OUTDATED" }, clock), null);
    assert.equal(whatsNewView(live([]), clock), null);
  });
});
