import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { describe, it } from "node:test";
import {
  codeChallengeMessage,
  codeKeyPublicKey,
  codeKeySeed,
  decodeCode,
  mintCode,
  signCodeChallenge,
} from "../code-key-derivation";
import {
  ceremonyArgumentHash,
  ceremonyArgumentJson,
  ceremonyProofMessage,
} from "../ceremony-proof";
import canonicalize from "canonicalize";
import { verifyEd25519 } from "../ed25519-verify";
import { checkCeremonyChallenge, mintCeremonyChallenge } from "../sign-in-challenge";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const range = (from: number, count: number) => Uint8Array.from({ length: count }, (_, index) => from + index);
const V1_CODE = "AAAQEAYEAUDAOCAJBIFQYDIOB4";
const TENANT_1 = "00000000-0000-4000-8000-000000000001";
const TENANT_2 = "00000000-0000-4000-8000-000000000002";
const V1_KEY = "3d32fae6018856b82e6ab795664037c710b50495d765ce328a13e3e532b2c739";
const V2_KEY = "b4a60f5e6a6d33b645439278e3bba00e71a0cb949e8e4b62f4c86e9e98c66d99";

// Node signs from a raw seed only through its PKCS#8 form (RFC 8410).
function nodeSigner(seed: Uint8Array) {
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });
  return (message: Uint8Array) => sign(null, message, key);
}

describe("code-key derivation (decision 6)", () => {
  // The keys side derives the same keys from the same codes; a drift here strands every code.
  it("matches V1 to V3, V1's seed and V1's signature", async () => {
    const code = decodeCode(V1_CODE)!;
    assert.equal(hex(code), "000102030405060708090a0b0c0d0e0f");
    assert.equal(hex(codeKeySeed(code, TENANT_1, 1)), "9d5d495692b88275a8a049cb29753a5b1a17448fc7259db70713a056c9f4a659");
    assert.equal(hex((await codeKeyPublicKey(V1_CODE, TENANT_1, 1))!), V1_KEY);
    assert.equal(hex((await codeKeyPublicKey(V1_CODE, TENANT_1, 2))!), V2_KEY);
    assert.equal(
      hex((await codeKeyPublicKey(V1_CODE, TENANT_2, 1))!),
      "4e0dd5b581804bf175059225495ea16899b0c2b5cd763fc4338a1dee9ac1d62d"
    );
    const signature = (await signCodeChallenge(V1_CODE, TENANT_1, 1, range(0xa0, 32)))!;
    assert.equal(
      hex(signature),
      "697ae5a047d2352904ba3e1bd62970b07f79ab13bca98c2948c5fcdb20c072628bbe6d0f048805b887a8877eb2aa8ad3a600afb9212c655deb2240d3123bd809"
    );
    // The server's check uses Node's crypto, not the client library.
    const message = codeChallengeMessage(TENANT_1, 1, range(0xa0, 32));
    assert.ok(verifyEd25519(Buffer.from(V1_KEY, "hex"), message, signature));
    assert.ok(!verifyEd25519(Buffer.from(V2_KEY, "hex"), message, signature));
  });

  it("accepts the typed form and refuses the four malformed codes", async () => {
    assert.equal(hex((await codeKeyPublicKey(" aaaq-eaye-auda-ocaj-bifq-ydio-b4 ", TENANT_1, 1))!), V1_KEY);
    for (const refused of [
      "AAAQEAYEAUDAOCAJBIFQYDIOBB",
      V1_CODE.slice(0, 25),
      ...["0", "1", "8", "9"].map((digit) => digit + V1_CODE.slice(1)),
      `AAAQ EAYEAUDAOCAJBIFQYDIOB4`,
    ]) {
      assert.equal(decodeCode(refused), null, refused);
      assert.equal(await codeKeyPublicKey(refused, TENANT_1, 1), null, refused);
    }
  });

  it("mints codes that decode back to their bytes", () => {
    const code = mintCode(() => range(0, 16));
    assert.equal(code, "AAAQ-EAYE-AUDA-OCAJ-BIFQ-YDIO-B4");
    assert.equal(hex(decodeCode(mintCode())!).length, 32);
  });
});

describe("ceremony proofs (decision 10)", () => {
  // The keys side signs these exact bytes; a serializer that orders or escapes differently fails every proof.
  it("rebuilds the proof vector's argument hash, message and signature", () => {
    const argumentHash = ceremonyArgumentHash("revokePasskey", { credentialId: "AQIDBAUGBwg" });
    assert.equal(argumentHash, "f50cbb6a4ec12696f5a902cbbd53eeef8b072078138e10a596e98da5678c0a45");
    const message = ceremonyProofMessage({
      op: "revokePasskey",
      argumentHash,
      cell: "abcdefghijklmnop",
      sessionId: "00000000-0000-4000-8000-000000000010",
      challenge: Buffer.from(range(0xc0, 32)).toString("base64url"),
      iat: 1798761600,
      exp: 1798761900,
    });
    assert.equal(
      message.subarray("evermatter/signin/v1/ceremony-proof".length + 1).toString("utf8"),
      '{"args":"f50cbb6a4ec12696f5a902cbbd53eeef8b072078138e10a596e98da5678c0a45","cell":"abcdefghijklmnop","challenge":"wMHCw8TFxsfIycrLzM3Oz9DR0tPU1dbX2Nna29zd3t8","exp":1798761900,"iat":1798761600,"op":"signin/v1/revokePasskey","session":"00000000-0000-4000-8000-000000000010","v":1}'
    );
    const signature = nodeSigner(range(0x20, 32))(message);
    assert.equal(
      signature.toString("hex"),
      "76436ba1cdb7cba567092b7cd8c0c380b451dbbdef55a60d43ef6bb67065f913444e4da60d3fd52283cffa0f48db64c04fce9016cbb33ee6ce2b1e161c46ab05"
    );
    assert.ok(
      verifyEd25519(Buffer.from("29acbae141bccaf0b22e1a94d34d0bc7361e526d0bfe12c89794bc9322966dd7", "hex"), message, signature)
    );
  });

  it("gives the keep vector's hash, whatever order or repeats the keep list arrives in", () => {
    const codeKeys = [{ kind: "recovery" as const, version: 2, publicKey: V2_KEY }];
    assert.equal(
      canonicalize(ceremonyArgumentJson("completeRekey", { keep: ["bQ", "Cw"], codeKeys })),
      `{"codeKeys":[{"kind":"recovery","publicKey":"${V2_KEY}","version":2}],"keep":["Cw","bQ"]}`
    );
    for (const keep of [["bQ", "Cw"], ["Cw", "bQ"], ["bQ", "Cw", "bQ"]]) {
      assert.equal(
        ceremonyArgumentHash("completeRekey", { keep, codeKeys }),
        "9afe60fb3d4ddfbe45f113cab32dcea839f00fb67986de3141c76b1cc00f519e"
      );
    }
  });
});

describe("ceremony challenges (decision 4)", () => {
  const key = Buffer.alloc(32, 9);
  const now = new Date("2026-06-01T00:00:00Z");

  it("binds a second-step challenge to its pending sign-in and expires a sign-in challenge after an hour", () => {
    const { challenge } = mintCeremonyChallenge("second_step", "pending-a", { now, key });
    assert.equal(Buffer.from(challenge, "base64url").length, 58);
    assert.ok(checkCeremonyChallenge(challenge, "second_step", "pending-a", { now, key }).digest.length === 32);
    assert.throws(() => checkCeremonyChallenge(challenge, "second_step", "pending-b", { now, key }), { code: "FACTOR_REFUSED" });
    assert.throws(() => checkCeremonyChallenge(challenge, "registration", "pending-a", { now, key }), { code: "FACTOR_REFUSED" });
    const signIn = mintCeremonyChallenge("sign_in", null, { now, key }).challenge;
    const later = (seconds: number) => new Date(now.getTime() + seconds * 1000);
    checkCeremonyChallenge(signIn, "sign_in", null, { now: later(3599), key });
    assert.throws(() => checkCeremonyChallenge(signIn, "sign_in", null, { now: later(3600), key }), { code: "CEREMONY_EXPIRED" });
    assert.throws(() => checkCeremonyChallenge(challenge, "second_step", "pending-a", { now: later(300), key }), {
      code: "CEREMONY_EXPIRED",
    });
  });
});
