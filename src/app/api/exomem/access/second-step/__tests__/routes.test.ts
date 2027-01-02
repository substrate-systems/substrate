import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type { SigningInBrowser } from "@/lib/exomem-hosted/recorded-browsers";

// The routes that finish the second step and start a recovery (tasks 3.2 and 5.5). The library
// calls are mocked: the PostgreSQL suites prove what they store. These cases prove the answer a
// browser gets: which cookies it sets and clears, and where the window goes next.
process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 7).toString("base64url");
process.env.EXOMEM_TOTP_SEED_KEYS = `k1:${Buffer.alloc(32, 5).toString("base64url")}`;
process.env.EXOMEM_PUBLIC_BASE_URL = "https://example.test";

const TENANT = "018f2d91-7c42-7000-8000-000000000061";
const KEY_A = "018f2d91-7c42-7000-8000-000000000064";
const KEY_B = "018f2d91-7c42-7000-8000-000000000065";
const LIVE_NONCE = "original-form-nonce";
const CONSENT_PATH = "/exomem/authorize?confirmation=current-request";
const APP_REDIRECT = "https://app.example.test/callback?code=issued&state=s";
const SESSION = {
  sessionId: "018f2d91-7c42-7000-8000-000000000062",
  sessionToken: Buffer.alloc(32, 0x51).toString("base64url"),
  sessionDigest: Buffer.alloc(32),
  csrfToken: Buffer.alloc(32, 0x52).toString("base64url"),
  csrfDigest: Buffer.alloc(32),
  expiresAt: new Date(Date.now() + 60 * 60_000),
};

// How the mocked step completes: an ordinary sign-in from an app's window, or an invitation.
let completion: { kind: "session"; formNonce: string | null } | { kind: "invitation"; formNonce: string | null } = {
  kind: "session",
  formNonce: null,
};
let stepCalls: { route: "app" | "passkey"; browser?: SigningInBrowser }[] = [];
let recoveryCalls: { browser: SigningInBrowser; signatures?: { codeKeyId: string; signature: Buffer }[] }[] = [];
let admissions: { oauth: unknown }[] = [];

before(() => {
  const completeWith = (route: "app" | "passkey") =>
    async (
      _digest: Buffer,
      input: { browser?: SigningInBrowser },
      _settings: unknown,
      admit: (input: { inviteDigest: Buffer; formNonce: string | null; ownerFactorCheck: unknown }) => Promise<unknown>,
      browser?: SigningInBrowser
    ) => {
      stepCalls.push({ route, browser: browser ?? input.browser });
      if (completion.kind === "invitation") {
        const admitted = await admit({ inviteDigest: Buffer.alloc(32, 0x61), formNonce: completion.formNonce, ownerFactorCheck: async () => "totp" });
        return { kind: "invitation", tenantId: TENANT, admitted, formNonce: completion.formNonce };
      }
      return { kind: "session", tenantId: TENANT, session: SESSION, formNonce: completion.formNonce };
    };
  mock.module("@/lib/exomem-hosted/second-step", {
    namedExports: {
      completeSecondStepWithApp: completeWith("app"),
      completeSecondStepWithPasskey: completeWith("passkey"),
      openInvitationSecondStep: async () => undefined,
    },
  });
  mock.module("@/lib/exomem-hosted/recovery", {
    namedExports: {
      recoveryChallenge: async () => ({ tenantId: TENANT, challenge: "ab".repeat(32), codeKeys: [{ id: KEY_A, version: 1 }] }),
      recoverWithCode: async (_digest: Buffer, input: { browser: SigningInBrowser; signatures: { codeKeyId: string; signature: Buffer }[] }) => {
        recoveryCalls.push({ browser: input.browser, signatures: input.signatures });
        return {
          tenantId: TENANT,
          recovery: { ...SESSION, recoverySessionId: "018f2d91-7c42-7000-8000-000000000063" },
        };
      },
    },
  });
  mock.module("@/lib/exomem-hosted/oauth-continuity", {
    namedExports: {
      oauthConsentPathForNonce: async (_request: Request, formNonce: string) => (formNonce === LIVE_NONCE ? CONSENT_PATH : null),
      liveOAuthContinuationForNonce: async (_request: Request, formNonce: string) =>
        formNonce === LIVE_NONCE ? { transaction: "tx", transactionDigest: Buffer.alloc(32), continuation: {} } : null,
      clearOAuthContinuationCookie: (response: { cookies: { set: (name: string, value: string, options: object) => void } }) =>
        response.cookies.set("evermatter_oauth_tx", "", { maxAge: 0 }),
    },
  });
  mock.module("@/lib/exomem-hosted/invite-redemption", {
    namedExports: {
      admitInviteForBrowser: async (input: { oauth: unknown }) => {
        admissions.push(input);
        return {
          tenantId: TENANT,
          session: SESSION,
          destination: input.oauth ? APP_REDIRECT : "/exomem/home",
          viaOAuth: input.oauth !== null,
          connected: input.oauth !== null,
        };
      },
    },
  });
});

after(() => mock.reset());

beforeEach(() => {
  completion = { kind: "session", formNonce: null };
  stepCalls = [];
  recoveryCalls = [];
  admissions = [];
});

function post(path: string, body: Record<string, unknown>, cookies: string): Request {
  return new Request(`https://example.test${path}`, {
    method: "POST",
    headers: { host: "example.test", origin: "https://example.test", "content-type": "application/json", cookie: cookies },
    body: JSON.stringify(body),
  });
}

/** Each Set-Cookie by name: its value, and whether it deletes the cookie. */
function setCookies(response: Response): Map<string, { value: string; cleared: boolean }> {
  const cookies = new Map<string, { value: string; cleared: boolean }>();
  for (const line of response.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const [name, ...value] = pair!.split("=");
    cookies.set(name!.trim(), { value: value.join("="), cleared: /max-age=0/i.test(line) });
  }
  return cookies;
}

const PENDING = `evermatter_sign_in_pending=${Buffer.alloc(32, 0x71).toString("base64url")}; evermatter_sign_in_device=known-browser`;

describe("second-step and recovery routes", () => {
  for (const route of ["app", "passkey"] as const) {
    const path = `/api/exomem/access/second-step/${route}`;
    const body = route === "app" ? { code: "123456" } : { response: { id: "credential", type: "public-key" } };

    it(`signs in with the ${route}, knows this browser, and returns an app's window to its request`, async () => {
      const { POST } = await import(`../${route}/route`);
      completion = { kind: "session", formNonce: LIVE_NONCE };
      const response: Response = await POST(post(path, body, PENDING));

      assert.equal(response.status, 200);
      const answer = await response.json();
      assert.equal(answer.status, "accepted");
      assert.equal(answer.destination, CONSENT_PATH);
      const cookies = setCookies(response);
      assert.equal(cookies.get("evermatter_session")?.value, SESSION.sessionToken);
      assert.ok(cookies.get("evermatter_sign_in_device")?.value, "a new device cookie for the account");
      assert.equal(cookies.get("evermatter_sign_in_device")?.cleared, false);
      assert.equal(cookies.get("evermatter_sign_in_pending")?.cleared, true);
      // The app's request stays open: the consent page that the window returns to answers it.
      assert.equal(cookies.has("evermatter_oauth_tx"), false);
      assert.equal(stepCalls[0]!.browser?.deviceCookie, "known-browser");
      // The browser keeps the token that the account recorded.
      assert.equal(
        cookies.get("evermatter_recorded_browser")?.value,
        stepCalls[0]!.browser?.token
      );
    });

    it(`admits an invitation through the app's live request with the ${route}, and ends that request's cookie`, async () => {
      const { POST } = await import(`../${route}/route`);
      completion = { kind: "invitation", formNonce: LIVE_NONCE };
      const response: Response = await POST(post(path, body, PENDING));

      assert.equal(response.status, 200);
      assert.equal((await response.json()).destination, APP_REDIRECT);
      assert.notEqual(admissions[0]!.oauth, null);
      const cookies = setCookies(response);
      assert.equal(cookies.get("evermatter_session")?.value, SESSION.sessionToken);
      assert.equal(cookies.get("evermatter_oauth_tx")?.cleared, true);
      assert.ok(cookies.get("evermatter_sign_in_device")?.value);
    });
  }

  it("sends a window whose app request is gone to the expired-request page", async () => {
    const { POST } = await import("../app/route");
    completion = { kind: "invitation", formNonce: "replaced-nonce" };
    const response: Response = await POST(post("/api/exomem/access/second-step/app", { code: "123456" }, PENDING));
    assert.equal((await response.json()).destination, "/exomem/authorize");
    assert.equal(admissions[0]!.oauth, null);
  });

  it("refuses to finish a step without its pending cookie", async () => {
    const { POST } = await import("../app/route");
    const response: Response = await POST(post("/api/exomem/access/second-step/app", { code: "123456" }, ""));
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, "SECOND_STEP_INVALID");
    assert.equal(stepCalls.length, 0);
    assert.equal(setCookies(response).has("evermatter_session"), false);
  });

  it("starts recovery with the recovery cookies and the device cookie, and no owner session", async () => {
    const { POST } = await import("../recovery/route");
    const response: Response = await POST(
      post(
        "/api/exomem/access/second-step/recovery",
        { signatures: [{ codeKeyId: KEY_A, signature: Buffer.alloc(64, 1).toString("base64url") }] },
        PENDING
      )
    );

    assert.equal(response.status, 200);
    const answer = await response.json();
    assert.equal(answer.status, "recovery");
    assert.equal(answer.destination, "/exomem/home");
    const cookies = setCookies(response);
    assert.equal(cookies.get("evermatter_recovery_session")?.value, SESSION.sessionToken);
    assert.equal(cookies.get("evermatter_recovery_csrf")?.value, SESSION.csrfToken);
    assert.ok(cookies.get("evermatter_sign_in_device")?.value);
    assert.equal(cookies.get("evermatter_sign_in_pending")?.cleared, true);
    // The recovery revoked every owner session: any owner cookies the browser still holds are
    // cleared too, so a dead owner cookie cannot shadow the recovery session it was left beside.
    assert.equal(cookies.get("evermatter_session")?.cleared, true);
    assert.equal(cookies.get("evermatter_csrf")?.cleared, true);
    assert.equal(recoveryCalls[0]!.browser.deviceCookie, "known-browser");
  });
  it("answers the recovery challenge with the account's tenant ID, which the page binds each code key to", async () => {
    const { POST } = await import("../recovery/challenge/route");
    const answer = await (await POST(post("/api/exomem/access/second-step/recovery/challenge", {}, PENDING))).json();
    assert.equal(answer.tenantId, TENANT);
    assert.deepEqual(answer.codeKeys, [{ id: KEY_A, version: 1 }]);
  });

  it("passes one signature per active code key to one recovery call, and refuses a malformed set before any try", async () => {
    const { POST } = await import("../recovery/route");
    const signature = (fill: number) => Buffer.alloc(64, fill).toString("base64url");
    const accepted = await POST(
      post(
        "/api/exomem/access/second-step/recovery",
        { signatures: [{ codeKeyId: KEY_A, signature: signature(1) }, { codeKeyId: KEY_B, signature: signature(2) }] },
        PENDING
      )
    );
    assert.equal(accepted.status, 200);
    assert.deepEqual(
      recoveryCalls[0]!.signatures!.map((entry) => [entry.codeKeyId, entry.signature[0]]),
      [[KEY_A, 1], [KEY_B, 2]]
    );

    const KEY_C = "018f2d91-7c42-7000-8000-000000000066";
    for (const signatures of [
      [],
      [{ codeKeyId: KEY_A, signature: signature(1) }, { codeKeyId: KEY_A, signature: signature(2) }],
      [KEY_A, KEY_B, KEY_C].map((codeKeyId) => ({ codeKeyId, signature: signature(1) })),
      [{ codeKeyId: KEY_A, signature: "short" }],
    ]) {
      const refused = await POST(post("/api/exomem/access/second-step/recovery", { signatures }, PENDING));
      assert.equal(refused.status, 400);
      assert.equal((await refused.json()).error.code, "INVALID_REQUEST");
    }
    assert.equal(recoveryCalls.length, 1, "a malformed set reaches no recovery and spends no try");
  });
});
