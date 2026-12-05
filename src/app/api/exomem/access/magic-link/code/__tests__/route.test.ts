import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type { NextRequest } from "next/server";

const CHALLENGE = Buffer.alloc(32, 0x23).toString("base64url");
const RIGHT_CODE = "482913";
const REFUSAL = {
  status: "code_refused",
  message: "That code did not work. Check the newest email, or request a new one.",
};

let redeemCalls: { code: string; browserChallenge: string }[] = [];
let paddedAnswers = 0;
let continuationLive = true;
let refusalStage: "budget" | "no_live_link" | "mismatch" | "link_gone" = "mismatch";

before(async () => {
  mock.module("@/lib/exomem-hosted/access", {
    namedExports: {
      padStartResponse: async () => {
        paddedAnswers += 1;
      },
      redeemSignInCode: async (input: { code: string; browserChallenge: string }) => {
        redeemCalls.push(input);
        if (input.code !== RIGHT_CODE) return { ok: false, stage: refusalStage };
        return {
          ok: true,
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
      oauthContinuationToken: () => "current-transaction",
      resolveOAuthContinuation: async () => (continuationLive ? {} : null),
      validateOAuthContinuationNonce: ({ formNonce }: { formNonce: string }) =>
        formNonce === "original-form-nonce",
      oauthConsentPath: () => "/exomem/authorize?confirmation=current-request",
    },
  });
});
after(() => mock.reset());
beforeEach(() => {
  redeemCalls = [];
  paddedAnswers = 0;
  continuationLive = true;
  refusalStage = "mismatch";
});

async function submit(
  body: unknown,
  options: { challenge?: boolean; origin?: string } = {}
): Promise<Response> {
  const { POST } = await import("../route");
  return POST(
    new Request("https://example.test/api/exomem/access/magic-link/code", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "example.test",
        origin: options.origin ?? "https://example.test",
        ...(options.challenge === false ? {} : { cookie: `exomem_magic_challenge=${CHALLENGE}` }),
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
      assert.doesNotMatch(response.headers.getSetCookie().join("\n"), /exomem_session=/);
    }
    // Only the well-formed tries with a challenge reach the redeem step.
    assert.equal(redeemCalls.length, 3);
    assert.equal(paddedAnswers, refusals.length, "every answer waits out the response floor");
  });

  it("keeps the challenge cookie after a refusal so the person can try again", async () => {
    const refused = await submit({ code: "000000" });
    assert.doesNotMatch(refused.headers.getSetCookie().join("\n"), /exomem_magic_challenge/);
  });

  it("signs in on the right code, with spaces, and clears the challenge cookie", async () => {
    const response = await submit({ code: "482 913" });
    assert.equal(response.status, 200);
    assert.deepEqual(redeemCalls, [{ code: RIGHT_CODE, browserChallenge: CHALLENGE }]);
    const cookies = response.headers.getSetCookie().join("\n");
    assert.match(cookies, /exomem_session=/);
    assert.match(cookies, /exomem_magic_challenge=.*Max-Age=0/i);
    const body = await response.json();
    assert.equal(body.destination, "/exomem/home");
    assert.equal(JSON.stringify(body).includes(RIGHT_CODE), false, "the code is not echoed");
    assert.equal(paddedAnswers, 1);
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

  it("rejects a cross-origin request and an unexpected body field before any try is counted", async () => {
    const crossOrigin = await submit({ code: RIGHT_CODE }, { origin: "https://attacker.example" });
    assert.equal(crossOrigin.status, 403);
    const padded = await submit({ code: RIGHT_CODE, padding: true });
    assert.equal(padded.status, 400);
    assert.equal(redeemCalls.length, 0);
  });
});
