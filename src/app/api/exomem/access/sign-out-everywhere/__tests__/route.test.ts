import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import {
  __setExomemSqlForTests,
  __setExomemTransactionForTests,
  type ExomemSql,
} from "@/lib/exomem-hosted/db";
import { digestSecret, generateExternalToken } from "@/lib/exomem-hosted/security";
import { POST as currentPath } from "@/app/api/evermatter/access/sign-out-everywhere/route";
import { POST } from "../route";

const SESSION = "018f2d91-7c42-7000-8000-000000000031";
const USER = "018f2d91-7c42-7000-8000-000000000032";
const TENANT = "018f2d91-7c42-7000-8000-000000000033";
const CSRF = generateExternalToken();
const HELD = "b".repeat(43);

let reviewer = false;
let live = true;
let liveUnderLock = true;
let statements: string[] = [];

/** Answers the reads by their marker, and notes what each statement is. */
const sql: ExomemSql = async (strings) => {
  const marker = /exomem:([a-z-]+)/.exec(strings.join(""))?.[1] ?? "unnamed";
  statements.push(marker);
  const rows: Record<string, unknown>[] =
    marker === "find-session" && live
      ? [
          {
            id: SESSION,
            user_id: USER,
            tenant_id: TENANT,
            csrf_digest: digestSecret(CSRF),
            expires_at: "2099-01-01T00:00:00.000Z",
            reviewer_credential_id: reviewer ? USER : null,
            credential_kind: null,
          },
        ]
      : marker === "factor-lock-tenant"
        ? [{ id: TENANT, owner_user_id: USER, marketplace_reviewer_purpose: false }]
        : marker === "factor-read-owner-session" && liveUnderLock
          ? [{ auth_methods: ["email_code"], created_at: new Date(0) }]
          : marker === "factor-read-account"
            ? [{ active_passkeys: 0, held_before: false }]
            : [];
  return { rows, rowCount: rows.length };
};

after(() => {
  __setExomemSqlForTests(null);
  __setExomemTransactionForTests(null);
});

beforeEach(() => {
  reviewer = false;
  live = true;
  liveUnderLock = true;
  statements = [];
  __setExomemSqlForTests(sql);
  __setExomemTransactionForTests(async (work) => work(sql));
});

function request(headers: Record<string, string> = {}): Request {
  return new Request("https://substratesystems.io/api/evermatter/access/sign-out-everywhere", {
    method: "POST",
    headers: {
      host: "substratesystems.io",
      origin: "https://substratesystems.io",
      cookie: `evermatter_session=${generateExternalToken()}; evermatter_csrf=${CSRF}; evermatter_recorded_browser=${HELD}`,
      "x-evermatter-csrf": CSRF,
      ...headers,
    },
  });
}

const ended = () =>
  statements.filter((marker) => /^(end|void|forget|replace|sign-out)/.test(marker));

describe("POST /api/evermatter/access/sign-out-everywhere", () => {
  it("is one route under both prefixes", () => assert.equal(currentPath, POST));

  it("ends what signs in and clears this browser's session, and gives this browser a new token", async () => {
    const response = await POST(request());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(ended(), [
      "end-other-sessions",
      "end-other-authorizations",
      "void-emailed-codes",
      "sign-out-everywhere-drop-pending",
      "sign-out-everywhere-drop-email-change",
      "forget-other-browsers",
      "end-device-cookie-proof",
      "replace-browser-token",
    ]);
    const cookies = response.headers.getSetCookie().join("\n");
    assert.match(cookies, /evermatter_session=;.*Max-Age=0/i);
    assert.match(cookies, /evermatter_csrf=;.*Max-Age=0/i);
    // A copy of the token that this browser held is worth nothing from here on.
    const token = /evermatter_recorded_browser=([A-Za-z0-9_-]{43});/.exec(cookies)?.[1];
    assert.ok(token);
    assert.notEqual(token, HELD);
    // The owner signs in again here at once, with a budget of their own for codes.
    assert.doesNotMatch(cookies, /sign_in_device/);
  });

  for (const [what, status, prepare, headers] of [
    ["without the CSRF value", 403, () => {}, { "x-evermatter-csrf": "" }],
    ["from another origin", 403, () => {}, { origin: "https://attacker.example" }],
    ["of a session that ended", 401, () => (live = false), {}],
    ["of a session that ends while it waits for the lock", 401, () => (liveUnderLock = false), {}],
    ["of a reviewer", 403, () => (reviewer = true), {}],
  ] as const) {
    it(`refuses a request ${what} and ends nothing`, async () => {
      prepare();
      const response = await POST(request(headers));
      assert.equal(response.status, status);
      assert.deepEqual(ended(), []);
      assert.doesNotMatch(
        response.headers.getSetCookie().join("\n"),
        /evermatter_session=|recorded_browser/
      );
    });
  }
});
