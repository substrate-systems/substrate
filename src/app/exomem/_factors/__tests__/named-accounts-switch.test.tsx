import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import type { SignInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";

// The switch names one account. Its own routes read the switch for the account that asks, and the
// sign-in step of the setup page and of an app's window offers a passkey on the trial address alone.
const TENANT = "66666666-6666-4666-8666-666666666666";
const ENV = {
  EXOMEM_PUBLIC_BASE_URL: "https://example.test",
  EXOMEM_PASSKEY_RP_ID: "example.test",
  EXOMEM_SIGN_IN_FACTORS: TENANT,
};
const prior = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
const SESSION = { userId: "user-1", tenantId: TENANT, email: "owner@example.test" };
let registeredWith: SignInFactorSettings | null = null;

before(() => {
  Object.assign(process.env, ENV);
  const lib = "@/lib/exomem-hosted";
  mock.module("next/headers", {
    namedExports: {
      cookies: async () => ({ get: () => ({ value: "s".repeat(43) }) }),
      headers: async () => new Headers({ host: "example.test" }),
    },
  });
  mock.module(`${lib}/db`, {
    namedExports: { executeExomemSql: null, findExomemSessionByDigest: async () => SESSION },
  });
  mock.module(`${lib}/sign-in-factor-cookies`, {
    namedExports: { resolveFactorActor: async () => ({ kind: "owner", tenantId: TENANT }) },
  });
  mock.module(`${lib}/ceremony-proof`, {
    namedExports: { keysSideRecords: { wired: false }, readTenantLockOn: async () => false },
  });
  mock.module(`${lib}/security-card`, {
    namedExports: { readSecurityCard: async () => ({ card: {}, webauthnUserHandle: null }) },
  });
  mock.module(`${lib}/code-keys`, { namedExports: { readCodeKeyInput: () => null } });
  mock.module(`${lib}/second-step-routes`, { namedExports: { recoveryFinished: null } });
  mock.module(`${lib}/passkeys`, {
    namedExports: {
      registerPasskey: async (_actor: unknown, _input: unknown, settings: SignInFactorSettings) => {
        registeredWith = settings;
        return { passkeyId: "passkey-1", ownerSession: null };
      },
    },
  });
  mock.module(`${lib}/sign-in-factor-routes`, {
    namedExports: {
      factorRoute: (
        _request: Request,
        _name: string,
        _rule: unknown,
        run: (id: string) => unknown
      ) => run("request-1"),
      json: (body: unknown) => Response.json(body),
      readFactorBody: async () => ({ kind: "passkey", response: {} }),
      credentialField: () => ({}),
      stringField: () => null,
    },
  });
  mock.module(`${lib}/account-view`, {
    namedExports: {
      loadExomemAccountView: async () => ({
        step: "subscribe",
        email: SESSION.email,
        plan: { friendPrice: null, source: "paddle" },
      }),
    },
  });
  mock.module(`${lib}/billing-account`, {
    namedExports: {
      ownerBillingSummary: async () => ({
        checkoutAvailable: false,
        placeReleased: false,
        confirmingTransactionId: "txn_paid",
      }),
    },
  });
  mock.module(`${lib}/cloud-status`, {
    namedExports: {
      getOwnerCloudStatus: async () => ({ state: "provisioning" }),
      isFirstStart: () => true,
    },
  });
  mock.module(`${lib}/consent-view`, {
    namedExports: {
      connectorSettingsUrl: () => ({ value: null }),
      loadConsentView: async () => ({
        step: "signin",
        signedInEmail: SESSION.email,
        app: {},
        connectorSettingsUrl: { value: null },
      }),
    },
  });
  mock.module("../../authorize/consent-screen", {
    namedExports: { consentScreen: () => "signin" },
  });
  for (const client of ["../../authorize/authorize-client", "../../setup/setup-client"])
    mock.module(client, { defaultExport: () => null });
});
after(() => {
  mock.reset();
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it("turns the sign-in factors on for the named account on its own routes", async () => {
  const request = new Request("https://example.test/api/exomem/access/factors");
  const { GET } = await import("@/app/api/exomem/access/factors/route");
  assert.equal((await (await GET(request)).json()).factorsOn, true);
  const { POST } = await import("@/app/api/exomem/access/factors/passkeys/route");
  assert.equal((await POST(request)).status, 200);
  assert.equal(registeredWith?.factorsOn, true);
});

it("offers a passkey on the trial address of the setup page and of an app's window", async () => {
  const { default: AuthorizePage } = await import("../../authorize/page");
  const { default: SetupPage } = await import("../../setup/page");
  for (const [passkey, offered] of [
    ["trial", true],
    [undefined, false],
    ["other", false],
  ] as const) {
    const searchParams = Promise.resolve({ passkey });
    const app = await AuthorizePage({ searchParams });
    const { passkeys } = (app.props as { request: { passkeys: { signIn: boolean } } }).request;
    assert.equal(passkeys.signIn, offered, `an app's window, ${passkey}`);
    const setup = await SetupPage({ searchParams });
    assert.equal(setup.props.facts.passkeys.signIn, offered, `the setup page, ${passkey}`);
    // The mark stays in the address: nothing that the pages hand on carries it.
    assert.doesNotMatch(JSON.stringify([app.props, setup.props]), /trial/);
  }
});

it("tells the checkout of both pages about a payment that our records do not have yet", async () => {
  const { default: AuthorizePage } = await import("../../authorize/page");
  const { default: SetupPage } = await import("../../setup/page");
  const searchParams = Promise.resolve({});
  const app = await AuthorizePage({ searchParams });
  const setup = await SetupPage({ searchParams });
  for (const facts of [app.props.request.account, setup.props.facts])
    assert.equal(facts.confirmingTransactionId, "txn_paid");
});
