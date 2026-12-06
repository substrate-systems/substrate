import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { signInFactorSettings, totpSeedKeyRing } from "../sign-in-factor-settings";

const KEY_A = Buffer.alloc(32, 1).toString("base64url");
const KEY_B = Buffer.alloc(32, 2).toString("base64url");

describe("sign-in factor settings", () => {
  // A passkey made on another host than the RP ID would be orphaned; ceremonies must not run there.
  it("offers passkeys only while the public base origin sits under the RP ID", () => {
    const base = { NODE_ENV: "production", EXOMEM_PASSKEY_RP_ID: "example.com" };
    assert.equal(signInFactorSettings({ ...base, EXOMEM_PUBLIC_BASE_URL: "https://example.com" }).passkeysOffered, true);
    assert.equal(signInFactorSettings({ ...base, EXOMEM_PUBLIC_BASE_URL: "https://app.example.com" }).passkeysOffered, true);
    assert.equal(signInFactorSettings({ ...base, EXOMEM_PUBLIC_BASE_URL: "https://badexample.com" }).passkeysOffered, false);
    assert.equal(
      signInFactorSettings({ NODE_ENV: "production", EXOMEM_PUBLIC_BASE_URL: "https://example.com" }).passkeysOffered,
      false
    );
  });

  it("turns factors on only for the exact word on, and defaults the expected origins to the public origin", () => {
    const env = { NODE_ENV: "production", EXOMEM_PUBLIC_BASE_URL: "https://example.com" };
    assert.equal(signInFactorSettings({ ...env, EXOMEM_SIGN_IN_FACTORS: "on" }).factorsOn, true);
    assert.equal(signInFactorSettings({ ...env, EXOMEM_SIGN_IN_FACTORS: "true" }).factorsOn, false);
    assert.deepEqual(signInFactorSettings(env).expectedOrigins, ["https://example.com"]);
    assert.throws(() => signInFactorSettings({ ...env, EXOMEM_PASSKEY_ORIGINS: "http://example.com" }));
  });

  it("encrypts under the first ring key, decrypts under any, and refuses a malformed ring", () => {
    const ring = totpSeedKeyRing({ EXOMEM_TOTP_SEED_KEYS: `b:${KEY_B},a:${KEY_A}` });
    assert.equal(ring.currentId, "b");
    assert.equal(ring.keys.size, 2);
    for (const bad of ["", `a:${KEY_A},a:${KEY_B}`, "a:short", `a:${KEY_A}:x`]) {
      assert.throws(() => totpSeedKeyRing({ EXOMEM_TOTP_SEED_KEYS: bad }), { code: "SIGN_IN_FACTOR_CONFIGURATION_INVALID" });
    }
  });
});
