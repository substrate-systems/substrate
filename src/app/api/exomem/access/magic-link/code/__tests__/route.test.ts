import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type { NextRequest } from "next/server";
import { setOperationalEventSinkForTests } from "@/lib/exomem-hosted/observability";
import type { SigningInBrowser } from "@/lib/exomem-hosted/recorded-browsers";

// The device cookie that a sign-in sets is signed with the control-plane key.
process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 7).toString("base64url");
const CHALLENGE = Buffer.alloc(32, 0x23).toString("base64url");
const RIGHT_CODE = "482913";
// A new person's code: the redeem step reports an invitation, not an owner's session.
const INVITE_CODE = "135790";
// An owner whose account holds a factor, and one whose account is pending enrolment after a recovery.
const SECOND_STEP_CODE = "246802";
const RECOVERY_CODE = "975310";
const FACTOR_TENANT = "018f2d91-7c42-7000-8000-000000000052";
const REFUSAL = {
  status: "code_refused",
  message: "That code did not work. Check the newest email, or request a new one.",
};

let redeemCalls: {
  code: string;
  browserChallenge: string;
  network: string;
  browser: SigningInBrowser;
  formNonce?: string | null;
  timeZone?: string | null;
  emailScheme?: string | null;
  themeChoice?: string | null;
}[] = [];
let paddedAnswers = 0;
let continuationLive = true;
let refusalStage: "budget" | "no_live_link" | "mismatch" | "link_gone" = "mismatch";
let admissions: {
  oauth: unknown;
  options: { timeZone?: string | null; monthlyUpdateEmail?: boolean };
}[] = [];
// What the invitation admission answers: the destination and whether it used up the app request.
let admission: { destination: string; connected: boolean } | null = null;
let events: { event: string; tenantId?: string }[] = [];
// The owner's account the invitation names holds a factor, so admission asks for the second step.
let inviteNeedsSecondStep = false;
let openedSteps: { tenantId: string; inviteDigest: Buffer; formNonce: string | null }[] = [];

before(async () => {
  mock.module("@/lib/exomem-hosted/access", {
    namedExports: {
      padStartResponse: async () => {
        paddedAnswers += 1;
      },
      redeemSignInCode: async (input: (typeof redeemCalls)[number]) => {
        redeemCalls.push(input);
        if (input.code === INVITE_CODE) {
          return { ok: true, kind: "invite", inviteDigest: Buffer.alloc(32, 0x31) };
        }
        if (input.code === SECOND_STEP_CODE) {
          return { ok: true, kind: "second_step", tenantId: FACTOR_TENANT, pendingSecret: "pending-secret" };
        }
        if (input.code === RECOVERY_CODE) {
          return {
            ok: true,
            kind: "recovery",
            tenantId: FACTOR_TENANT,
            recovery: {
              sessionToken: "recovery-token",
              csrfToken: "recovery-csrf",
              expiresAt: new Date(Date.now() + 60 * 60_000),
            },
          };
        }
        if (input.code !== RIGHT_CODE) return { ok: false, stage: refusalStage };
        return {
          ok: true,
          kind: "sign_in",
          session: {
            userId: "018f2d91-7c42-7000-8000-000000000021",
            tenantId: "018f2d91-7c42-7000-8000-000000000022",
            sessionId: "018f2d91-7c42-7000-8000-000000000023",
            sessionToken: Buffer.alloc(32, 0x21).toString("base64url"),
            sessionDigest: Buffer.alloc(32),
            csrfToken: Buffer.alloc(32, 0x22).toString("base64url"),
            csrfDigest: Buffer.alloc(32),
            expiresAt: new Date(Date.now() + 60_000),
          },
        };
      },
    },
  });
  mock.module("@/lib/exomem-hosted/oauth-continuity", {
    namedExports: {
      // The helper finds the browser's own app request for the nonce, or none.
      oauthConsentPathForNonce: async (_request: Request, formNonce: string) =>
        continuationLive && formNonce === "original-form-nonce"
          ? "/exomem/authorize?confirmation=current-request"
          : null,
      liveOAuthContinuationForNonce: async (_request: Request, formNonce: string) =>
        continuationLive && formNonce === "original-form-nonce" ? { app: "request" } : null,
      clearOAuthContinuationCookie: (response: {
        cookies: { set: (name: string, value: string, options: object) => void };
      }) => response.cookies.set("exomem_oauth_tx", "", { maxAge: 0 }),
    },
  });
  mock.module("@/lib/exomem-hosted/invite-redemption", {
    namedExports: {
      admitInviteForBrowser: async (input: (typeof admissions)[number]) => {
        admissions.push(input);
        if (inviteNeedsSecondStep) {
          const { SecondStepRequired } = await import("@/lib/exomem-hosted/sign-in-factor-state");
          throw new SecondStepRequired(FACTOR_TENANT);
        }
        if (!admission) return null;
        return {
          tenantId: "018f2d91-7c42-7000-8000-000000000042",
          session: {
            sessionToken: Buffer.alloc(32, 0x41).toString("base64url"),
            csrfToken: Buffer.alloc(32, 0x42).toString("base64url"),
            expiresAt: new Date(Date.now() + 60_000),
          },
          viaOAuth: input.oauth !== null,
          ...admission,
        };
      },
    },
  });
  mock.module("@/lib/exomem-hosted/second-step", {
    namedExports: {
      openInvitationSecondStep: async (input: (typeof openedSteps)[number]) => {
        openedSteps.push(input);
      },
    },
  });
});
after(() => {
  setOperationalEventSinkForTests(null);
  mock.reset();
});
beforeEach(() => {
  events = [];
  setOperationalEventSinkForTests((line) => events.push(JSON.parse(line)));
  redeemCalls = [];
  admissions = [];
  admission = { destination: "/exomem/home", connected: false };
  paddedAnswers = 0;
  continuationLive = true;
  refusalStage = "mismatch";
  inviteNeedsSecondStep = false;
  openedSteps = [];
});

async function submit(
  body: unknown,
  options: { challenge?: boolean; origin?: string; forwardedFor?: string; device?: string } = {}
): Promise<Response> {
  const { POST } = await import("../route");
  return POST(
    new Request("https://example.test/api/exomem/access/magic-link/code", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "example.test",
        origin: options.origin ?? "https://example.test",
        "x-forwarded-for": options.forwardedFor ?? "203.0.113.9",
        cookie: [
          ...(options.challenge === false ? [] : [`exomem_magic_challenge=${CHALLENGE}`]),
          ...(options.device ? [`exomem_sign_in_device=${options.device}`] : []),
        ].join("; "),
      },
      body: JSON.stringify(body),
    }) as unknown as NextRequest
  );
}

describe("sign-in code route", () => {
  it("answers every refusal with one status and one body", async () => {
    const refusals: Response[] = [
      await submit({ code: RIGHT_CODE }, { challenge: false }),
      await submit({ code: "12345" }),
      await submit({ code: "12345a" }),
      await submit({ code: "000000" }),
    ];
    refusalStage = "budget";
    refusals.push(await submit({ code: "000000" }));
    refusalStage = "no_live_link";
    refusals.push(await submit({ code: "000000" }));
    for (const response of refusals) {
      assert.equal(response.status, 401);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), REFUSAL);
      assert.doesNotMatch(
        response.headers.getSetCookie().join("\n"),
        /(evermatter|exomem)_session=/
      );
    }
    // Only the well-formed tries with a challenge reach the redeem step.
    assert.equal(redeemCalls.length, 3);
    assert.equal(paddedAnswers, refusals.length, "every answer waits out the response floor");
  });

  it("keeps the challenge cookie after a refusal so the person can try again", async () => {
    const refused = await submit({ code: "000000" });
    assert.doesNotMatch(
      refused.headers.getSetCookie().join("\n"),
      /(evermatter|exomem)_magic_challenge/
    );
  });

  it("counts no invitation when an owner signs in", async () => {
    await submit({ code: RIGHT_CODE });
    assert.equal(events.filter((event) => event.event === "access.invite.redeemed").length, 0);
  });

  it("hands the browser's device cookie to the budget check, and sets none on a refusal", async () => {
    const refused = await submit({ code: "000000" }, { device: "v1.1.device.mac" });
    assert.equal(redeemCalls[0]!.browser.deviceCookie, "v1.1.device.mac");
    assert.equal(refused.status, 401);
    assert.deepEqual(await refused.json(), REFUSAL);
    assert.doesNotMatch(
      refused.headers.getSetCookie().join("\n"),
      /(evermatter|exomem)_sign_in_device|recorded_browser/
    );
  });

  it("signs in on the right code, with spaces, and clears the challenge cookie", async () => {
    const response = await submit({ code: "482 913" });
    assert.equal(response.status, 200);
    const browser = redeemCalls[0]?.browser;
    assert.deepEqual(redeemCalls, [
      {
        code: RIGHT_CODE,
        browserChallenge: CHALLENGE,
        network: "203.0.113.9",
        browser: { token: browser?.token, userAgent: null, deviceCookie: null },
        formNonce: null,
        timeZone: null,
        emailScheme: null,
        themeChoice: null,
      },
    ]);
    const cookies = response.headers.getSetCookie().join("\n");
    assert.match(cookies, /evermatter_session=/);
    assert.match(cookies, /evermatter_magic_challenge=.*Max-Age=0/i);
    // The browser is now known to the account, for 400 days, and only the current access routes
    // receive it, whichever prefix the sign-in came through.
    const device = response.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith("evermatter_sign_in_device="));
    assert.match(device ?? "", /Path=\/api\/evermatter\/access(;|$)/);
    assert.match(device ?? "", /Max-Age=34560000/);
    assert.match(device ?? "", /HttpOnly/i);
    assert.match(device ?? "", /SameSite=lax/i);
    // The browser keeps the token that the account recorded, so its next sign-in sends no email.
    assert.ok(browser?.token);
    assert.match(cookies, new RegExp(`evermatter_recorded_browser=${browser.token};`));
    const body = await response.json();
    assert.equal(body.destination, "/exomem/home");
    assert.equal(JSON.stringify(body).includes(RIGHT_CODE), false, "the code is not echoed");
    assert.equal(paddedAnswers, 1);
  });

  // The link's redeem route records these for the account; a person who signs in with the code
  // must not be left on the defaults. A value the route cannot read is dropped, as for the link.
  it("passes the window's time zone, email scheme and theme to the redeem", async () => {
    await submit({
      code: RIGHT_CODE,
      timeZone: "Europe/Helsinki",
      emailScheme: "dark",
      themeChoice: "auto",
    });
    await submit({
      code: RIGHT_CODE,
      timeZone: "Not/AZone",
      emailScheme: "sepia",
      themeChoice: "sepia",
    });
    assert.deepEqual(
      redeemCalls.map(({ timeZone, emailScheme, themeChoice }) => ({
        timeZone,
        emailScheme,
        themeChoice,
      })),
      [
        { timeZone: "Europe/Helsinki", emailScheme: "dark", themeChoice: "auto" },
        { timeZone: null, emailScheme: null, themeChoice: null },
      ]
    );
  });

  // One IPv6 host owns a /64, so a budget keyed on the whole network address would give one guesser 2^64.
  it("keys the failure budget on an IPv6 address's /64 and an IPv4 network address as it is", async () => {
    await submit({ code: "000000" }, { forwardedFor: "2001:db8:1:2:aaaa:bbbb:cccc:dddd" });
    await submit({ code: "000000" }, { forwardedFor: "2001:db8:1:2::1" });
    await submit({ code: "000000" }, { forwardedFor: "198.51.100.4" });
    assert.deepEqual(
      redeemCalls.map((call) => call.network),
      ["2001:db8:1:2::/64", "2001:db8:1:2::/64", "198.51.100.4"]
    );
  });

  it("continues to the consent page of the window's own live app request", async () => {
    const response = await submit({ code: RIGHT_CODE, formNonce: "original-form-nonce" });
    assert.equal(response.status, 200);
    assert.equal(
      (await response.json()).destination,
      "/exomem/authorize?confirmation=current-request"
    );
  });

  it("sends an app window whose request was replaced to the expired-request page", async () => {
    const response = await submit({ code: RIGHT_CODE, formNonce: "other-form-nonce" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).destination, "/exomem/authorize");
  });

  it("sends an app window whose request expired to the expired-request page", async () => {
    continuationLive = false;
    const response = await submit({ code: RIGHT_CODE, formNonce: "original-form-nonce" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).destination, "/exomem/authorize");
  });

  describe("a new person's code", () => {
    it("admits the invitation as its link does and signs the window in", async () => {
      admission = { destination: "/exomem/setup", connected: false };
      const response = await submit({ code: INVITE_CODE, timeZone: "Europe/Helsinki" });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).destination, "/exomem/setup");
      // A window with no app request is admitted without one, and the switch starts off.
      assert.equal(admissions.length, 1);
      assert.equal(admissions[0]!.oauth, null);
      assert.equal(admissions[0]!.options.timeZone, "Europe/Helsinki");
      assert.equal(admissions[0]!.options.monthlyUpdateEmail, false);
      const cookies = response.headers.getSetCookie().join("\n");
      assert.match(cookies, /evermatter_session=/);
      assert.match(cookies, /evermatter_magic_challenge=.*Max-Age=0/i);
    });

    // The link's route counts an invitation it admits without an app request; the code path counts
    // it the same way, so the redemption count does not depend on which email the person used.
    it("counts the invitation as redeemed, as its link does", async () => {
      await submit({ code: INVITE_CODE });
      const redeemed = events.filter((event) => event.event === "access.invite.redeemed");
      assert.deepEqual(
        redeemed.map((event) => event.tenantId),
        ["018f2d91-7c42-7000-8000-000000000042"]
      );
    });

    it("leaves an invitation that the app's own request carried to the app's events", async () => {
      await submit({ code: INVITE_CODE, formNonce: "original-form-nonce" });
      assert.equal(events.filter((event) => event.event === "access.invite.redeemed").length, 0);
    });

    it("resumes the window's own live app request and ends it when the app is connected", async () => {
      admission = { destination: "https://app.example/callback?code=abc&state=s", connected: true };
      const response = await submit({ code: INVITE_CODE, formNonce: "original-form-nonce" });
      assert.equal(response.status, 200);
      assert.equal(
        (await response.json()).destination,
        "https://app.example/callback?code=abc&state=s"
      );
      assert.deepEqual(admissions[0]!.oauth, { app: "request" });
      assert.match(response.headers.getSetCookie().join("\n"), /exomem_oauth_tx=.*Max-Age=0/i);
    });

    it("sends a window whose app request is gone to the expired-request page, admitted without it", async () => {
      continuationLive = false;
      const response = await submit({ code: INVITE_CODE, formNonce: "original-form-nonce" });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).destination, "/exomem/authorize");
      assert.equal(admissions[0]!.oauth, null);
    });

    it("refuses with the one uniform answer when the invitation is no longer live", async () => {
      admission = null;
      const response = await submit({ code: INVITE_CODE });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), REFUSAL);
      assert.doesNotMatch(
        response.headers.getSetCookie().join("\n"),
        /(evermatter|exomem)_session=/
      );
      assert.equal(paddedAnswers, 1);
    });
  });

  describe("an account with a factor or pending enrolment", () => {
    it("opens the second step with its own cookie and no session, carrying the window's form nonce", async () => {
      const response = await submit({ code: SECOND_STEP_CODE, formNonce: "original-form-nonce" });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, "second_step");
      const cookies = response.headers.getSetCookie().join("\n");
      assert.match(cookies, /evermatter_sign_in_pending=pending-secret;.*HttpOnly/i);
      assert.doesNotMatch(cookies, /(evermatter|exomem)_session=/);
      assert.equal(redeemCalls[0]!.formNonce, "original-form-nonce");
      assert.equal(paddedAnswers, 1);
    });

    it("opens a recovery session with its own cookies on Home's recovery view, and no owner session", async () => {
      const response = await submit({ code: RECOVERY_CODE });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.status, "recovery");
      assert.equal(body.destination, "/exomem/home");
      const cookies = response.headers.getSetCookie().join("\n");
      assert.match(cookies, /evermatter_recovery_session=recovery-token/);
      assert.match(cookies, /evermatter_recovery_csrf=recovery-csrf/);
      // Recovery clears the revoked owner cookie and sets no owner session in its place.
      assert.doesNotMatch(cookies, /(evermatter|exomem)_session=[^;\s]/);
      assert.match(cookies, /evermatter_session=;[^,]*Max-Age=0/i);
    });

    it("keeps an invitation unused and opens the second step when its owner holds a factor", async () => {
      inviteNeedsSecondStep = true;
      const response = await submit({ code: INVITE_CODE, formNonce: "original-form-nonce" });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, "second_step");
      assert.equal(openedSteps.length, 1);
      assert.equal(openedSteps[0]!.tenantId, FACTOR_TENANT);
      assert.deepEqual(openedSteps[0]!.inviteDigest, Buffer.alloc(32, 0x31));
      assert.equal(openedSteps[0]!.formNonce, "original-form-nonce");
      const cookies = response.headers.getSetCookie().join("\n");
      assert.match(cookies, /evermatter_sign_in_pending=/);
      assert.doesNotMatch(cookies, /(evermatter|exomem)_session=/);
    });
  });

  it("rejects a cross-origin request and an unexpected body field before any try is counted", async () => {
    const crossOrigin = await submit({ code: RIGHT_CODE }, { origin: "https://attacker.example" });
    assert.equal(crossOrigin.status, 403);
    const padded = await submit({ code: RIGHT_CODE, padding: true });
    assert.equal(padded.status, 400);
    assert.equal(redeemCalls.length, 0);
  });
});
