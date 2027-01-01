/**
 * Another site cannot use a signed-in person's cookies to disconnect an app, answer an invitation,
 * delete the account, start a payment or change paid storage. `sessions.test.ts` proves the check
 * itself; its result is unused in a route, so only a call through each route shows it is still made.
 */

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { __setExomemSqlForTests, __setExomemTransactionForTests } from "../db";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../renamed-cookies";
import { digestSecret, generateExternalToken } from "../security";

// Rate-limit keys are digested with it.
process.env.EXOMEM_CONTROL_PLANE_KEY ??= Buffer.alloc(32, 7).toString("base64url");

const HOST = "app.example.test";
const USER = "11111111-1111-4111-8111-111111111111";
const TENANT = "22222222-2222-4222-8222-222222222222";
const RECORD = "33333333-3333-4333-8333-333333333333";
const sessionToken = generateExternalToken();
const csrfToken = generateExternalToken();

type Handler = (request: never, context: never) => Promise<Response>;

const ROUTES: Array<{ name: string; load: () => Promise<{ POST: unknown }>; body: object }> = [
  {
    name: "disconnect an app",
    load: () => import("../../../app/api/exomem/apps/[id]/disconnect/route"),
    body: {},
  },
  {
    name: "answer an invitation",
    load: () => import("../../../app/api/exomem/invites/decision/route"),
    body: { token: generateExternalToken(), choice: "keep_plan" },
  },
  {
    name: "ask for deletion",
    load: () => import("../../../app/api/exomem/deletion/request/route"),
    body: {},
  },
  {
    name: "confirm deletion",
    load: () => import("../../../app/api/exomem/deletion/confirm/route"),
    body: { token: generateExternalToken() },
  },
  {
    name: "start a payment",
    load: () => import("../../../app/api/exomem/billing/checkout/route"),
    body: {},
  },
  {
    name: "open the billing portal",
    load: () => import("../../../app/api/exomem/billing/portal/route"),
    body: {},
  },
  {
    name: "change paid storage",
    load: () => import("../../../app/api/exomem/storage/route"),
    body: { action: "confirm", tenantBinding: TENANT, operationId: RECORD },
  },
];

const savedStorageFlag = process.env.EXOMEM_CLOUD_STORAGE_ENABLED;
let work = 0;

function post(body: object, headers: Record<string, string>): Request {
  return new Request(`https://${HOST}/api/exomem/owner`, {
    method: "POST",
    headers: {
      host: HOST,
      "content-type": "application/json",
      cookie: `${SESSION_COOKIE.name}=${sessionToken}; ${CSRF_COOKIE.name}=${csrfToken}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("requests that carry the owner's cookies", () => {
  before(() => {
    process.env.EXOMEM_CLOUD_STORAGE_ENABLED = "true";
    __setExomemSqlForTests(async (strings) => {
      if (strings.join("?").includes("exomem:find-session")) {
        return {
          rows: [
            {
              id: RECORD,
              user_id: USER,
              tenant_id: TENANT,
              csrf_digest: digestSecret(csrfToken),
              expires_at: new Date(Date.now() + 60_000).toISOString(),
              reviewer_credential_id: null,
              credential_kind: null,
              theme_choice: null,
              email_scheme: null,
            },
          ],
          rowCount: 1,
        };
      }
      work += 1;
      return { rows: [], rowCount: 0 };
    });
    __setExomemTransactionForTests(async () => {
      work += 1;
      throw new Error("no transaction in this test");
    });
  });

  beforeEach(() => {
    work = 0;
  });

  after(() => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    if (savedStorageFlag === undefined) delete process.env.EXOMEM_CLOUD_STORAGE_ENABLED;
    else process.env.EXOMEM_CLOUD_STORAGE_ENABLED = savedStorageFlag;
  });

  for (const { name, load, body } of ROUTES) {
    it(`cannot ${name} from another site or without the page's proof`, async () => {
      const handle = (await load()).POST as Handler;
      const call = (headers: Record<string, string>) =>
        handle(
          post(body, headers) as never,
          { params: Promise.resolve({ id: RECORD }) } as never
        );
      const own = { origin: `https://${HOST}`, [CSRF_HEADER.name]: csrfToken };

      assert.equal((await call({ ...own, origin: "https://other.example.test" })).status, 403);
      assert.equal((await call({ origin: own.origin })).status, 403);
      assert.equal(work, 0, "a refused request does no work");

      await call(own);
      assert.ok(work > 0, "the page's own request goes past the check");
    });
  }
});
