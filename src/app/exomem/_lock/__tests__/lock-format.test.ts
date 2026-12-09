import assert from "node:assert/strict";
import { createCipheriv, hkdfSync } from "node:crypto";
import { describe, it } from "node:test";
import { cloudX25519Recipient } from "@/lib/exomem/cloud-age-recipient";
import {
  escrowRecipient,
  fromBase64url,
  keyCheckValue,
  openCheckedWrap,
  openWrap,
  sealWrap,
  wrapAad,
  type WrapPurpose,
} from "../lock-format";

// Fixed inputs. The expected bytes come from this author's implementation and a Node crypto
// re-computation below; they are inputs for the independent vectors of task 5.21, not those vectors.
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const root = Uint8Array.from({ length: 32 }, (_, index) => index);
const prf = Uint8Array.from({ length: 32 }, (_, index) => 0xa0 + (index % 16));
const nonce = Uint8Array.from({ length: 12 }, (_, index) => 0xf0 + index);
const CELL = "abcdefghijklmn23";
const OTHER_CELL = "abcdefghijklmn24";

function nodeInfo(label: string, cellId: string, version: number): Buffer {
  const versionBytes = Buffer.alloc(4);
  versionBytes.writeUInt32BE(version);
  return Buffer.concat([
    Buffer.from(label),
    Buffer.of(0),
    Buffer.from(cellId, "ascii"),
    versionBytes,
  ]);
}

describe("tenant-lock version 1 wrap envelope", () => {
  it("seals 01 || nonce || ciphertext || tag under the table's HKDF info and additional data", async () => {
    const wrap = await sealWrap({
      purpose: "prf_passkey",
      ikm: prf,
      root,
      cellId: CELL,
      version: 1,
      nonce,
    });
    const key = Buffer.from(
      hkdfSync(
        "sha256",
        prf,
        Buffer.alloc(32),
        nodeInfo("evermatter/lock/v1/wrap/prf", CELL, 1),
        32
      )
    );
    const aad = Buffer.concat([
      Buffer.from("evermatter/lock/v1/wrap-aad"),
      Buffer.of(0, 1),
      Buffer.from("prf_passkey"),
      Buffer.of(0),
      Buffer.from(CELL),
      Buffer.of(0, 0, 0, 1),
    ]);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad);
    const body = Buffer.concat([cipher.update(root), cipher.final(), cipher.getAuthTag()]);
    assert.equal(hex(wrap), hex(Buffer.concat([Buffer.of(1), nonce, body])));
    assert.equal(
      hex(wrap),
      "01f0f1f2f3f4f5f6f7f8f9fafbac438367e5737ec53ed2bcb343317b58056766f5f7ab6a7e42bd655a0ebbf05ecd2b39596198940daff86a1b491d73ea"
    );
    assert.equal(hex(wrapAad("prf_passkey", CELL, 1)), hex(aad));
  });

  it("refuses a wrap made for another cell, purpose or version, and a malformed envelope", async () => {
    const wrap = await sealWrap({ purpose: "password", ikm: prf, root, cellId: CELL, version: 1 });
    assert.deepEqual(
      await openWrap({ purpose: "password", ikm: prf, wrap, cellId: CELL, version: 1 }),
      root
    );
    assert.equal(
      await openWrap({ purpose: "password", ikm: prf, wrap, cellId: OTHER_CELL, version: 1 }),
      null
    );
    assert.equal(
      await openWrap({
        purpose: "prf_passkey" as WrapPurpose,
        ikm: prf,
        wrap,
        cellId: CELL,
        version: 1,
      }),
      null
    );
    assert.equal(
      await openWrap({ purpose: "password", ikm: prf, wrap, cellId: CELL, version: 2 }),
      null
    );
    const otherFormat = Uint8Array.from(wrap);
    otherFormat[0] = 2;
    assert.equal(
      await openWrap({
        purpose: "password",
        ikm: prf,
        wrap: otherFormat,
        cellId: CELL,
        version: 1,
      }),
      null
    );
    assert.equal(
      await openWrap({
        purpose: "password",
        ikm: prf,
        wrap: wrap.subarray(0, 60),
        cellId: CELL,
        version: 1,
      }),
      null
    );
  });

  it("derives the key-check value as the first 16 bytes of the root's kcv output and stops on a mismatch", async () => {
    const expected = Buffer.from(
      hkdfSync("sha256", root, Buffer.alloc(32), nodeInfo("evermatter/lock/v1/kcv", CELL, 1), 32)
    ).subarray(0, 16);
    assert.equal(hex(keyCheckValue(root, CELL, 1)), hex(expected));
    const code = Uint8Array.from({ length: 16 }, (_, index) => index * 7);
    const wrap = await sealWrap({
      purpose: "recovery_code",
      ikm: code,
      root,
      cellId: CELL,
      version: 1,
    });
    const checked = {
      purpose: "recovery_code" as const,
      ikm: code,
      wrap,
      cellId: CELL,
      version: 1,
    };
    assert.deepEqual(await openCheckedWrap({ ...checked, keyCheckValue: expected }), root);
    const wrong = Uint8Array.from(expected);
    wrong[0]! ^= 1;
    assert.equal(await openCheckedWrap({ ...checked, keyCheckValue: wrong }), null);
  });

  it("refuses a cell ID outside [a-z2-7]{16} instead of normalising it", () => {
    assert.throws(() => keyCheckValue(root, "ABCDEFGHIJKLMN23", 1));
    assert.throws(() => keyCheckValue(root, "abcdefghijklmn2", 1));
  });

  it("derives the escrow recipient from the root-derived X25519 age identity", async () => {
    const recipient = await escrowRecipient(root, CELL, 1);
    assert.equal(recipient, "age1zyz95kwfarky3lm8ut9hw5majvg45n2ywcclcsr0gvy9geg0suqsacu2e5");
    assert.equal(cloudX25519Recipient.safeParse(recipient).success, true);
    assert.match(recipient, /^age1[02-9ac-hj-np-z]{58}$/);
    assert.equal(await escrowRecipient(root, CELL, 1), recipient);
    assert.notEqual(await escrowRecipient(root, OTHER_CELL, 1), recipient);
    assert.notEqual(await escrowRecipient(root, CELL, 2), recipient);
  });

  it("accepts only the canonical unpadded base64url text of its bytes", () => {
    assert.deepEqual(fromBase64url("-_8"), Uint8Array.of(0xfb, 0xff));
    assert.deepEqual(fromBase64url(""), new Uint8Array(0));
    // Padding, the standard alphabet, whitespace and non-zero trailing bits all decode under atob.
    for (const text of ["-_8=", "+/8", "-_ 8", "-_9"]) {
      assert.throws(() => fromBase64url(text), /canonical unpadded base64url/, text);
    }
  });
});
