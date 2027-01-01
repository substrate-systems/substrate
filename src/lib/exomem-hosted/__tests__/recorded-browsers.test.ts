import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { NextResponse } from "next/server";
import {
  applyRecordedBrowserCookie,
  newBrowserEmailTurn,
  signingInBrowser,
  type RecentNewBrowserEmail,
} from "../recorded-browsers";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TOKEN = "a".repeat(43);

function signIn(headers: Record<string, string> = {}): Request {
  return new Request("https://substratesystems.io/api/evermatter/access/magic-link/code", {
    method: "POST",
    headers,
  });
}

describe("the browser of a sign-in", () => {
  it("keeps the token that the browser holds and renews its cookie", () => {
    const request = signIn({
      cookie: `evermatter_recorded_browser=${TOKEN}`,
      "user-agent": "Test/1.0",
    });
    assert.equal(signingInBrowser(request).token, TOKEN);
    assert.equal(signingInBrowser(request).userAgent, "Test/1.0");
    const response = NextResponse.json({});
    applyRecordedBrowserCookie(response, request);
    const cookie = response.headers.get("set-cookie")!;
    assert.match(cookie, new RegExp(`^evermatter_recorded_browser=${TOKEN};`));
    assert.match(cookie, /Path=\/api;/);
    assert.match(cookie, /Max-Age=34560000/);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=lax/i);
  });

  // The account records the token before the answer sets it. Two draws would leave the browser
  // unrecorded, so each of its sign-ins would send the email.
  it("sets the same new token that the sign-in recorded", () => {
    const request = signIn();
    const { token } = signingInBrowser(request);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    const response = NextResponse.json({});
    applyRecordedBrowserCookie(response, request);
    assert.match(
      response.headers.get("set-cookie")!,
      new RegExp(`^evermatter_recorded_browser=${token};`)
    );
    assert.notEqual(signingInBrowser(signIn()).token, token);
  });

  it("gives a new token to a browser whose cookie is no token", () => {
    for (const held of ["", "short", "a".repeat(44), `${"a".repeat(42)}!`]) {
      const { token } = signingInBrowser(signIn({ cookie: `evermatter_recorded_browser=${held}` }));
      assert.match(token, /^[A-Za-z0-9_-]{43}$/);
      assert.notEqual(token, held);
    }
  });
});

/** The emails that the rule queues for these sign-ins, the way the outbox keeps them. */
function queue(signIns: readonly number[]) {
  const emails: { id: string; dueAt: number; signInAt: number; pause: string | null }[] = [];
  for (const at of signIns) {
    const recent: RecentNewBrowserEmail[] = emails
      .filter((email) => email.dueAt > at - DAY)
      .sort((one, other) => other.dueAt - one.dueAt)
      .slice(0, 4)
      .map((email) => ({ id: email.id, dueAt: new Date(email.dueAt), waits: email.dueAt > at }));
    const turn = newBrowserEmailTurn(recent);
    if (turn.send === "covered") continue;
    emails.push({
      id: `email-${emails.length + 1}`,
      dueAt: turn.send === "later" ? turn.notBefore.getTime() : at,
      signInAt: at,
      pause: turn.send === "later" ? turn.pause : null,
    });
  }
  return emails;
}

describe("the limit on new-browser emails", () => {
  it("sends three at once, then one further email when the first is a day old", () => {
    const emails = queue([0, 1, 2, 3, 4, 5].map((hours) => hours * HOUR));
    assert.deepEqual(
      emails.map(({ dueAt, signInAt }) => [dueAt, signInAt]),
      [
        [0, 0],
        [HOUR, HOUR],
        [2 * HOUR, 2 * HOUR],
        [DAY + 1, 3 * HOUR],
      ]
    );
  });

  for (const [every, step] of [
    ["three hours", 3 * HOUR],
    ["fifty minutes", 50 * 60 * 1000],
    ["seven hours", 7 * HOUR],
  ] as const) {
    it(`forgets no browser when one is new every ${every} for two days`, () => {
      const signIns: number[] = [];
      for (let at = 0; at < 2 * DAY; at += step) signIns.push(at);
      const emails = queue(signIns);
      for (const { dueAt } of emails) {
        const day = emails.filter((email) => email.dueAt >= dueAt && email.dueAt < dueAt + DAY);
        assert.ok(day.length <= 3, `${day.length} emails in the 24 hours after ${dueAt}`);
      }
      const pauses = emails.flatMap((email) => email.pause ?? []);
      assert.equal(new Set(pauses).size, pauses.length, "two emails wait for one pause");
      // Every sign-in is told of by an email that goes out at it or after it, within a day.
      for (const at of signIns) {
        assert.ok(
          emails.some((email) => email.dueAt >= at && email.dueAt <= at + DAY + 1),
          `no email after the sign-in at ${at}`
        );
      }
    });
  }
});

// A way in that skips the check would let a stranger in without an email, and no other test would
// notice. Each insert of an owner session needs a check of its own in the same file.
it("checks the browser at every insert of an owner session", () => {
  const src = join(process.cwd(), "src");
  const count = (source: string, pattern: RegExp) => source.match(pattern)?.length ?? 0;
  const unequal: string[] = [];
  let inserts = 0;
  for (const file of readdirSync(src, { recursive: true }) as string[]) {
    if (!/\.tsx?$/.test(file) || file.includes("__tests__")) continue;
    // Reviewers sign in with a credential that we give them, and get no email.
    if (file.endsWith("cloud-reviewer-access-store.ts")) continue;
    const source = readFileSync(join(src, file), "utf8");
    const inserted = count(source, /INSERT INTO exomem_sessions\b/g);
    if (inserted === 0) continue;
    inserts += inserted;
    const checked = count(source, /await (recordBrowserSignIn|input\.recordBrowser)\(/g);
    if (checked !== inserted) unequal.push(`${file}: ${inserted} inserts, ${checked} checks`);
  }
  assert.deepEqual(unequal, []);
  assert.equal(inserts, 7);
});
