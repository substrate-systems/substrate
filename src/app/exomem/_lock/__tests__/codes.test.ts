import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { base64url, keyCheckValue } from "../lock-format";
import { codeFileName, codeFileText, codeFromFile, mintCodeWrap, openCodeWrap, savedCodeMatches } from "../codes";

const CELL = "abcdefghijklmn23";
const TENANT = "00000000-0000-4000-8000-0000000000aa";
const root = Uint8Array.from({ length: 32 }, (_, index) => index ^ 0x5a);
const kcv = base64url(keyCheckValue(root, CELL, 1));

describe("tenant-lock code wraps", () => {
  it("passes the saved-code check only for the code that opens the exact wrap and derives the registered key", async () => {
    const minted = await mintCodeWrap({ kind: "recovery", root, cellId: CELL, rootKeyVersion: 1, tenantId: TENANT, codeKeyVersion: 3 });
    const check = { kind: "recovery" as const, wrap: minted.wrap, keyCheckValue: kcv, cellId: CELL, rootKeyVersion: 1, tenantId: TENANT, codeKey: minted.codeKey };
    const typed = minted.code.toLowerCase().replaceAll("-", " ");
    assert.equal(await savedCodeMatches({ ...check, typed }), true);

    const other = await mintCodeWrap({ kind: "recovery", root, cellId: CELL, rootKeyVersion: 1, tenantId: TENANT, codeKeyVersion: 3 });
    assert.equal(await savedCodeMatches({ ...check, typed: other.code }), false);
    // The right code against a key registered under another version or account is refused too.
    assert.equal(await savedCodeMatches({ ...check, typed, codeKey: { ...minted.codeKey, version: 4 } }), false);
    assert.equal(
      await savedCodeMatches({ ...check, typed, tenantId: "00000000-0000-4000-8000-0000000000bb" }),
      false
    );
    // A recovery wrap does not open as a contact wrap.
    assert.equal(
      await openCodeWrap({ kind: "contact", typed, wrap: minted.wrap, keyCheckValue: kcv, cellId: CELL, rootKeyVersion: 1 }),
      null
    );
  });

  it("round-trips a code through its file, reading only the Code: line", async () => {
    const minted = await mintCodeWrap({ kind: "contact", root, cellId: CELL, rootKeyVersion: 1, tenantId: TENANT, codeKeyVersion: 1 });
    const text = codeFileText({ kind: "contact", email: "owner@example.com", code: minted.code, created: new Date("2026-12-08T10:00:00Z") });
    assert.equal(codeFileName("contact"), "evermatter-contact-code.txt");
    assert.equal(text.includes("\r"), false);
    const read = codeFromFile(text.replaceAll("\n", "\r\n"));
    assert.equal(read, minted.code);
    assert.deepEqual(
      await openCodeWrap({ kind: "contact", typed: read!, wrap: minted.wrap, keyCheckValue: kcv, cellId: CELL, rootKeyVersion: 1 }),
      root
    );
  });
});
