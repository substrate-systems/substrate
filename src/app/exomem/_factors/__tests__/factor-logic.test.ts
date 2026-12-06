import assert from "node:assert/strict";
import { it } from "node:test";
import type { PasskeyView } from "@/lib/exomem-hosted/passkeys";
import type { SecurityCard } from "@/lib/exomem-hosted/security-card";
import { isLastFactor, proofNeeded, recommendationFor, recoveryCodeNeeded } from "../factor-logic";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const passkey: PasskeyView = {
  id: "00000000-0000-4000-8000-0000000000a1",
  credentialId: "AQIDBA",
  name: "Work laptop",
  attachment: "platform",
  transports: ["internal"],
  aaguid: "00000000-0000-0000-0000-000000000000",
  backupEligible: true,
  backedUp: true,
  userVerified: true,
  prfEnabled: "unknown",
  createdAt: minutesAgo(60 * 24),
  lastUsedAt: null,
  status: { state: "active" },
};

// An owner who signed in with the emailed code 2 minutes ago and holds nothing yet.
const fresh: SecurityCard = {
  session: "owner",
  pendingEnrolment: false,
  passkeys: [],
  authenticatorApp: null,
  codeKeys: [],
  methods: ["email_code"],
  authenticatedAt: minutesAgo(2),
  factorCheckedAt: null,
};

const on = { factorsOn: true, passkeysOffered: true, dismissed: false };

it("recommends both factors to an owner without either, and nothing once dismissed", () => {
  assert.equal(recommendationFor(fresh, on), "both");
  assert.equal(recommendationFor(fresh, { ...on, dismissed: true }), null);
});

it("recommends only the authenticator app where a passkey cannot be added", () => {
  assert.equal(recommendationFor(fresh, { ...on, passkeysOffered: false }), "app");
});

it("recommends the app to an owner with a passkey, and nothing to one with both", () => {
  const withPasskey = { ...fresh, passkeys: [passkey] };
  assert.equal(recommendationFor(withPasskey, on), "app");
  const withBoth: SecurityCard = {
    ...withPasskey,
    authenticatorApp: {
      id: "app",
      state: "active",
      createdAt: minutesAgo(5),
      confirmedAt: minutesAgo(5),
    },
  };
  assert.equal(recommendationFor(withBoth, on), null);
});

it("offers no first factor while the switch is off, nor anything in a recovery session", () => {
  assert.equal(recommendationFor(fresh, { ...on, factorsOn: false }), null);
  assert.equal(
    recommendationFor({ ...fresh, session: "recovery", pendingEnrolment: true }, on),
    null
  );
});

it("lets a fresh emailed-code sign-in add a first factor, and asks an older one for the email check", () => {
  assert.equal(proofNeeded(fresh, NOW), "none");
  assert.equal(proofNeeded({ ...fresh, authenticatedAt: minutesAgo(11) }, NOW), "mailbox");
  // A passkey sign-in proves no mailbox.
  assert.equal(proofNeeded({ ...fresh, methods: ["passkey"] }, NOW), "mailbox");
});

it("asks an account with a factor for a check older than 15 minutes", () => {
  const withPasskey = { ...fresh, passkeys: [passkey] };
  assert.equal(proofNeeded({ ...withPasskey, factorCheckedAt: minutesAgo(3) }, NOW), "none");
  assert.equal(
    proofNeeded({ ...withPasskey, factorCheckedAt: minutesAgo(16) }, NOW),
    "factor_check"
  );
  assert.equal(proofNeeded(withPasskey, NOW), "factor_check");
});

it("lets a recovery session enrol on its own recovery within 10 minutes", () => {
  const recovering: SecurityCard = {
    ...fresh,
    session: "recovery",
    pendingEnrolment: true,
    methods: [],
  };
  assert.equal(proofNeeded(recovering, NOW), "none");
  assert.equal(proofNeeded({ ...recovering, authenticatedAt: minutesAgo(12) }, NOW), "mailbox");
});

it("issues a recovery code only with the first factor of an account without one", () => {
  assert.equal(recoveryCodeNeeded(fresh), true);
  const kept = {
    ...fresh,
    codeKeys: [{ id: "k", kind: "recovery" as const, version: 1, createdAt: minutesAgo(9) }],
  };
  assert.equal(recoveryCodeNeeded(kept), false);
  assert.equal(recoveryCodeNeeded({ ...fresh, passkeys: [passkey] }), false);
});

it("warns only when the removal leaves the emailed code alone", () => {
  const onePasskey = { ...fresh, passkeys: [passkey] };
  assert.equal(isLastFactor(onePasskey, "passkey"), true);
  const locked: SecurityCard = {
    ...onePasskey,
    authenticatorApp: {
      id: "app",
      state: "locked",
      createdAt: minutesAgo(5),
      confirmedAt: minutesAgo(5),
    },
  };
  // A locked app still counts as a factor (decision 5).
  assert.equal(isLastFactor(locked, "passkey"), false);
  assert.equal(isLastFactor(locked, "app"), false);
});
