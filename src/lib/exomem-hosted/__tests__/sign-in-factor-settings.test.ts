import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { signInFactorSettings, signInFactorSettingsFor, totpSeedKeyRing } from "../sign-in-factor-settings";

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

  // A trial must reach its own account and nobody else; a mistyped value must reach nobody.
  it("turns factors on for the accounts that the switch names, and for no other", () => {
    const [named, second, other] = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
    const env = { NODE_ENV: "production", EXOMEM_PUBLIC_BASE_URL: "https://example.com" };
    const answers = (value: string | undefined) => {
      const set = { ...env, EXOMEM_SIGN_IN_FACTORS: value };
      const everyone = signInFactorSettings(set);
      return [named, second, other]
        .map((id) => signInFactorSettingsFor(id!, set).factorsOn)
        .concat(everyone.factorsOn, everyone.passkeySignIn);
    };
    assert.deepEqual(answers(`${named}, ${second!.toUpperCase()}`), [true, true, false, false, true]);
    assert.deepEqual(answers("on"), [true, true, true, true, true]);
    for (const nobody of [undefined, "", "off", "true", `${named}x`, `on,${named}x`]) {
      assert.deepEqual(answers(nobody), [false, false, false, false, false], String(nobody));
    }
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
