import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchingTotpStep, openTotpSecret, sealTotpSecret, totpEnrolmentUri } from "../totp";

const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");
const ring = (entries: [string, number][], currentId = entries[0][0]) => ({
  currentId,
  keys: new Map(entries.map(([id, fill]) => [id, Buffer.alloc(32, fill)])),
});
const IDS = { tenantId: "00000000-0000-4000-8000-000000000001", authenticatorId: "00000000-0000-4000-8000-0000000000aa" };

describe("authenticator-app check", () => {
  // RFC 6238 Appendix B, SHA-1: the apps people use compute exactly these.
  it("accepts the RFC 6238 SHA-1 test vectors at their own step", () => {
    for (const [seconds, code] of [
      [59, "94287082"],
      [1111111109, "07081804"],
      [1111111111, "14050471"],
      [1234567890, "89005924"],
      [2000000000, "69279037"],
      [20000000000, "65353130"],
    ] as const) {
      const now = new Date(seconds * 1000);
      assert.equal(matchingTotpStep({ secret: RFC_SECRET, code, afterStep: null, now, digits: 8 }), Math.floor(seconds / 30));
    }
  });

  it("accepts T-1 to T+1 only, and only above the last accepted step", () => {
    const now = new Date(1111111111 * 1000);
    const step = Math.floor(1111111111 / 30);
    const at = (offsetSteps: number) => new Date(now.getTime() + offsetSteps * 30_000);
    // 14050471 is the code of `step`; seen from one step later and earlier it still matches.
    assert.equal(matchingTotpStep({ secret: RFC_SECRET, code: "14050471", afterStep: null, now: at(1), digits: 8 }), step);
    assert.equal(matchingTotpStep({ secret: RFC_SECRET, code: "14050471", afterStep: null, now: at(-1), digits: 8 }), step);
    assert.equal(matchingTotpStep({ secret: RFC_SECRET, code: "14050471", afterStep: null, now: at(2), digits: 8 }), null);
    assert.equal(matchingTotpStep({ secret: RFC_SECRET, code: "14050471", afterStep: step, now, digits: 8 }), null);
    assert.equal(matchingTotpStep({ secret: RFC_SECRET, code: "1405047", afterStep: null, now, digits: 8 }), null);
  });
});

describe("authenticator-app secret at rest", () => {
  // A database copy alone must reveal no secret, and a row moved to another account must not open.
  it("opens under any ring key by its key ID, and never for another tenant or authenticator", () => {
    const sealed = sealTotpSecret(RFC_SECRET, IDS, ring([["a", 1]]));
    assert.ok(!JSON.stringify(sealed).includes(RFC_SECRET.toString("base64url")));
    assert.deepEqual(openTotpSecret(sealed, IDS, ring([["b", 2], ["a", 1]])), RFC_SECRET);
    assert.throws(() => openTotpSecret(sealed, { ...IDS, tenantId: IDS.authenticatorId }, ring([["a", 1]])));
    assert.throws(() => openTotpSecret(sealed, { ...IDS, authenticatorId: IDS.tenantId }, ring([["a", 1]])));
    assert.throws(() => openTotpSecret(sealed, IDS, ring([["b", 2]])));
  });

  it("names the issuer and the secret in the enrolment URI", () => {
    const { uri, secretText } = totpEnrolmentUri(RFC_SECRET, "owner@example.com");
    // The Base32 of RFC 6238's test secret "1234567890", twice.
    const rfcSecretText = "GEZDGNBVGY3TQOJQ".repeat(2);
    assert.equal(secretText, rfcSecretText);
    assert.match(uri, /^otpauth:\/\/totp\/Evermatter:owner%40example\.com\?/);
    assert.match(uri, /issuer=Evermatter/);
    assert.match(uri, new RegExp(`secret=${rfcSecretText}`));
  });
});
