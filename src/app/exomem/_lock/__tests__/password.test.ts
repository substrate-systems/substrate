import assert from "node:assert/strict";
import { argon2Sync } from "node:crypto";
import { describe, it } from "node:test";
import { verifyEd25519 } from "@/lib/exomem-hosted/ed25519-verify";
import { passwordCheckMessage } from "@/lib/exomem-hosted/lock-formats";
import { base64url, fromBase64url, keyCheckValue } from "../lock-format";
import {
  ARGON2_V1,
  argon2ParametersAccepted,
  enrolPassword,
  passwordArgon2,
  passwordStrength,
  preparePasswordUnlock,
} from "../password";

const CELL = "abcdefghijklmn23";
const root = Uint8Array.from({ length: 32 }, (_, index) => 255 - index);
const salt = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
// "Å" as A + combining ring: NFKC turns it into U+00C5, so both spellings are one password.
const decomposed = "correct horse A\u030A battery";
const composed = "correct horse \u00C5 battery";

describe("tenant-lock unlock password", () => {
  it("runs Argon2id over the NFKC bytes with the version 1 parameters", async () => {
    const ours = await passwordArgon2(decomposed, salt, ARGON2_V1);
    const node = argon2Sync("argon2id", {
      message: Buffer.from(composed, "utf8"),
      nonce: Buffer.from(salt),
      memory: ARGON2_V1.memoryKiB,
      passes: ARGON2_V1.iterations,
      parallelism: ARGON2_V1.parallelism,
      tagLength: 32,
    });
    assert.equal(Buffer.from(ours).toString("hex"), Buffer.from(node).toString("hex"));
  });

  it("signs a challenge the platform verifies against the enrolled check key, and unwraps the root", async () => {
    const enrolled = await enrolPassword({ password: composed, root, cellId: CELL, version: 1, salt });
    const challenge = Uint8Array.from({ length: 32 }, (_, index) => index * 3);
    const issued = {
      challenge: base64url(challenge),
      salt: enrolled.salt,
      memoryKiB: enrolled.memoryKiB,
      iterations: enrolled.iterations,
      parallelism: enrolled.parallelism,
    };
    const right = await preparePasswordUnlock({ password: decomposed, cellId: CELL, version: 1, challenge: issued });
    assert.ok(right);
    const publicKey = fromBase64url(enrolled.checkPublicKey);
    const message = passwordCheckMessage(challenge, CELL);
    assert.equal(verifyEd25519(publicKey, message, fromBase64url(right.signature)), true);
    assert.deepEqual(await right.open({ wrap: enrolled.wrap, keyCheckValue: kcvOf(root) }), root);

    const wrong = await preparePasswordUnlock({ password: "correct horse battery", cellId: CELL, version: 1, challenge: issued });
    assert.equal(verifyEd25519(publicKey, message, fromBase64url(wrong!.signature)), false);
    const otherCell = passwordCheckMessage(challenge, "abcdefghijklmn24");
    assert.equal(verifyEd25519(publicKey, otherCell, fromBase64url(right.signature)), false);
  });

  it("refuses stored parameters outside the bounds before deriving anything", async () => {
    for (const params of [
      { ...ARGON2_V1, memoryKiB: 65_535 },
      { ...ARGON2_V1, memoryKiB: 262_145 },
      { ...ARGON2_V1, iterations: 2 },
      { ...ARGON2_V1, iterations: 9 },
      { ...ARGON2_V1, parallelism: 3 },
      { ...ARGON2_V1, parallelism: 9 },
    ])
      assert.equal(argon2ParametersAccepted(params, salt), false, JSON.stringify(params));
    assert.equal(argon2ParametersAccepted(ARGON2_V1, salt.subarray(0, 15)), false);
    const refused = await preparePasswordUnlock({
      password: composed,
      cellId: CELL,
      version: 1,
      challenge: { challenge: base64url(new Uint8Array(32)), salt: base64url(salt), ...ARGON2_V1, memoryKiB: 1024 },
    });
    assert.equal(refused, null);
  });

  it("holds a password to the configured floor of estimated guesses", () => {
    assert.equal(passwordStrength("password123", 1e10).acceptable, false);
    assert.equal(passwordStrength("violet-quarry-ninety-lantern-drizzle", 1e10).acceptable, true);
  });
});

function kcvOf(value: Uint8Array): string {
  return base64url(keyCheckValue(value, CELL, 1));
}
