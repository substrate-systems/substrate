/**
 * Independent conformance check of the tenant lock's browser modules against the shared version 1
 * vectors. An independent Python generator in the Evermatter repository produced them; the browser
 * modules' own tests pin bytes from their own code, which proves nothing about the contract.
 *
 * `fixtures/tenant-lock-v1-vectors.json` is the ONE copy here. It is copied from Evermatter's
 * docs/contracts/tenant-lock-v1-vectors.json at commit de733bf0 (Evermatter main) and is never edited here: a change to the vectors is copied again from
 * Evermatter's docs/contracts, together with its tenant-lock-v1-vectors.md.
 *
 * Wrap negative cases are checked at the stage the vector names: a length or format-byte refusal
 * never derives a key or calls AES-GCM, an authentication failure reaches AES-GCM and is rejected there.
 */

import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getPublicKeyAsync } from "@noble/ed25519";
import {
  decodeCode,
  codeKeyPublicKey,
  codeKeySeed,
  codeChallengeMessage,
  mintCode,
  signCodeChallenge,
} from "@/lib/exomem-hosted/code-key-derivation";
import { passwordCheckMessage, prfEvalInput } from "@/lib/exomem-hosted/lock-formats";
import { codeFileName, codeFileText, codeFromFile, openCodeWrap } from "../codes";
import {
  base64url,
  ceremonyPublicKey,
  ceremonySeed,
  escrowRecipient,
  fromBase64url,
  keyCheckValue,
  openWrap,
  passwordCheckSeed,
  sealWrap,
  wrapAad,
  type WrapPurpose,
} from "../lock-format";
import {
  ARGON2_V1,
  argon2ParametersAccepted,
  type Argon2Parameters,
  enrolPassword,
  passwordArgon2,
  preparePasswordUnlock,
} from "../password";
import { unlockPasskeyWrap } from "../passkey-prf";

type Case = Record<string, unknown> & { name: string };
type Vectors = {
  deterministic_inputs: {
    cell_id: string;
    root_key_hex: string;
    root_key_version: number;
    account_id: string;
  };
  hkdf: {
    cell_bound_input_hex: string;
    cell_bound_cases: { label: string; output_hex: string }[];
    signin_code: {
      typed_form: string;
      code_bytes_hex: string;
      vectors: {
        account_id: string;
        code_key_version: number;
        seed_hex: string;
        public_key_hex: string;
      }[];
      challenge: { challenge_hex: string; message_hex: string; signature_hex: string };
    };
  };
  prf: {
    salt_hex: string;
    eval_first_hex: string;
    eval_first_length_bytes: number;
    fixed_prf_output_hex: string;
    refused_output_cases: (Case & { output_hex: string })[];
  };
  wrap_envelopes: {
    envelope_length_bytes: number;
    plaintext_root_hex: string;
    cases: Record<
      string,
      {
        additional_data_hex: string;
        envelope_hex: string;
        nonce_hex: string;
        key_input_hex: string;
        wrap_key_hex: string;
      }
    >;
    negative_cases: (Case & {
      purpose: WrapPurpose;
      cell_id: string;
      key_version: number;
      envelope_hex: string;
      additional_data_hex: string;
      expected_failure_stage: "length" | "format_byte" | "authentication";
    })[];
    transport: {
      envelope_hex: string;
      unpadded_base64url: string;
      refused_cases: (Case & { transport: string })[];
    };
  };
  password: {
    accepted_parameter_bounds: { iterations: number[]; lanes: number[]; memory_cost_kib: number[] };
    argon2id: { salt_hex: string; output_hex: string };
    check_seed_hex: string;
    check_public_key_hex: string;
    check_message: { challenge_hex: string; message_hex: string; signature_hex: string };
    composed_input: string;
    decomposed_input: string;
    normalised_utf8_hex: string;
    compatibility_cases: {
      name: string;
      input: string;
      normalised_utf8_hex: string;
      argon2id_output_hex: string;
      wrap_key_hex: string;
      check_seed_hex: string;
      check_public_key_hex: string;
      must_differ_from_nfc: boolean;
      nfc_utf8_hex: string;
      nfc_argon2id_output_hex: string;
    }[];
    upper_bound_cases: {
      name: string;
      input: string;
      normalised_input: string;
      salt_hex: string;
      memory_cost_kib: number;
      iterations: number;
      lanes: number;
      must_accept: boolean;
      argon2id_output_hex: string;
      check_seed_hex: string;
    }[];
    accepted_row_cases: (Case & {
      must_accept: boolean;
      parameters: {
        iterations: number;
        lanes: number;
        memory_cost_kib: number;
        salt_length: number;
      };
    })[];
    // A refused row may leave a field out or hold a string or a fraction, so the values are unknown.
    refused_parameter_cases: (Case & {
      parameters: {
        iterations?: unknown;
        lanes?: unknown;
        memory_cost_kib?: unknown;
        output_length?: unknown;
        salt_length?: number;
        version?: unknown;
      };
    })[];
    whitespace_cases: (Case & {
      input: string;
      argon2id_output_hex: string;
      check_seed_hex: string;
      must_differ_from_trimmed: boolean;
      trimmed_argon2id_output_hex: string;
    })[];
  };
  codes: {
    recovery: CodeVector;
    contact: CodeVector;
    accepted_normalisation_cases: (Case & { typed: string; decoded_bytes_hex: string })[];
    refused: (Case & { code: string })[];
  };
  root_derived_keys: {
    ceremony: { seed_hex: string; public_key_hex: string };
    escrow: { age_recipient: string };
    key_check: { value_hex: string };
  };
};
type CodeVector = {
  bytes_hex: string;
  code: string;
  file_name: string;
  file_text: string;
  wrap_key_hex: string;
};

const vectors = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./fixtures/tenant-lock-v1-vectors.json", import.meta.url)),
    "utf8"
  )
) as Vectors;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const bytes = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(Buffer.from(text, "hex"));

const CELL = vectors.deterministic_inputs.cell_id;
const VERSION = vectors.deterministic_inputs.root_key_version;
const ROOT = bytes(vectors.deterministic_inputs.root_key_hex);

describe("tenant-lock v1 vectors: HKDF labels", () => {
  const input = bytes(vectors.hkdf.cell_bound_input_hex);
  const outputFor = (label: string): string =>
    vectors.hkdf.cell_bound_cases.find((entry) => entry.label === label)!.output_hex;

  it("derives the ceremony seed, public key, escrow recipient and key-check value", async () => {
    assert.equal(hex(ceremonySeed(input, CELL, VERSION)), outputFor("evermatter/lock/v1/ceremony"));
    assert.equal(
      hex(ceremonySeed(ROOT, CELL, VERSION)),
      vectors.root_derived_keys.ceremony.seed_hex
    );
    assert.equal(
      hex(await ceremonyPublicKey(ROOT, CELL, VERSION)),
      vectors.root_derived_keys.ceremony.public_key_hex
    );
    // The escrow scalar is private to the module; its age recipient proves it, byte for byte.
    assert.equal(
      await escrowRecipient(ROOT, CELL, VERSION),
      vectors.root_derived_keys.escrow.age_recipient
    );
    const kcv = hex(keyCheckValue(input, CELL, VERSION));
    assert.equal(kcv, outputFor("evermatter/lock/v1/kcv").slice(0, 32));
    assert.equal(kcv, vectors.root_derived_keys.key_check.value_hex);
  });

  it("derives the password check seed from a stand-in key", () => {
    assert.equal(
      hex(passwordCheckSeed(input, CELL, VERSION)),
      outputFor("evermatter/lock/v1/check/password")
    );
  });

  for (const [label, purpose] of [
    ["evermatter/lock/v1/wrap/prf", "prf_passkey"],
    ["evermatter/lock/v1/wrap/password", "password"],
  ] as const) {
    it(`derives the ${label} wrap key from a stand-in key`, async () => {
      // The wrap key is private, so open an envelope sealed with it using the vector's output as the AES key.
      const nonce = bytes("000102030405060708090a0b");
      const envelope = await sealWrap({
        purpose,
        ikm: input,
        root: ROOT,
        cellId: CELL,
        version: VERSION,
        nonce,
      });
      const decipher = createDecipheriv("aes-256-gcm", bytes(outputFor(label)), nonce);
      decipher.setAAD(wrapAad(purpose, CELL, VERSION));
      decipher.setAuthTag(envelope.subarray(45));
      const opened = Buffer.concat([decipher.update(envelope.subarray(13, 45)), decipher.final()]);
      assert.equal(opened.toString("hex"), vectors.deterministic_inputs.root_key_hex);
    });
  }

  it("accounts for every label: covered above, through a purpose vector, or a named gap", () => {
    const covered = new Set([
      "evermatter/lock/v1/ceremony",
      "evermatter/lock/v1/escrow",
      "evermatter/lock/v1/kcv",
      "evermatter/lock/v1/check/password",
      "evermatter/lock/v1/wrap/prf",
      "evermatter/lock/v1/wrap/password",
      // The code wrap takes 16 code bytes, never the 32-byte stand-in; the code envelope vectors cover it.
      "evermatter/lock/v1/wrap/code",
      // The browser modules hold no content-key derivation: the node agent owns it.
      "evermatter/lock/v1/content/inner-layer",
      "evermatter/lock/v1/content/media-bundle",
    ]);
    assert.deepEqual(
      vectors.hkdf.cell_bound_cases
        .map((entry) => entry.label)
        .filter((label) => !covered.has(label)),
      []
    );
  });

  it("derives the sign-in code seed, public key and challenge signature", async () => {
    const signin = vectors.hkdf.signin_code;
    const code = bytes(signin.code_bytes_hex);
    for (const entry of signin.vectors) {
      const seed = codeKeySeed(code, entry.account_id, entry.code_key_version);
      assert.equal(hex(seed), entry.seed_hex);
      assert.equal(hex(await getPublicKeyAsync(seed)), entry.public_key_hex);
    }
    const first = signin.vectors[0]!;
    // The typed form is lowercase with hyphens and outer spaces.
    assert.equal(
      hex((await codeKeyPublicKey(signin.typed_form, first.account_id, first.code_key_version))!),
      first.public_key_hex
    );
    const challenge = bytes(signin.challenge.challenge_hex);
    assert.equal(
      hex(codeChallengeMessage(first.account_id, first.code_key_version, challenge)),
      signin.challenge.message_hex
    );
    const signature = await signCodeChallenge(
      signin.typed_form,
      first.account_id,
      first.code_key_version,
      challenge
    );
    assert.equal(hex(signature!), signin.challenge.signature_hex);
  });
});

describe("tenant-lock v1 vectors: passkey PRF", () => {
  it("builds the 60-byte PRF evaluation input", () => {
    const input = prfEvalInput(bytes(vectors.prf.salt_hex));
    assert.equal(input.length, vectors.prf.eval_first_length_bytes);
    assert.equal(hex(input), vectors.prf.eval_first_hex);
  });

  for (const refusal of vectors.prf.refused_output_cases) {
    it(`refuses a ${refusal.name} PRF output before any key derivation or wrap request`, async () => {
      const calls: string[] = [];
      const restore = stubBrowser({
        prfOutput: bytes(refusal.output_hex),
        onFetch: (url) => calls.push(url),
      });
      try {
        const result = await unlockPasskeyWrap({ cellId: CELL });
        assert.deepEqual(result, { ok: false, failure: "prf_wrong_size" });
      } finally {
        restore();
      }
      // Only the options request was made: the refusal came before the wrap was fetched or opened.
      assert.deepEqual(calls, ["/api/exomem/cloud/lock/unlock/passkey/options"]);
    });
  }
});

describe("tenant-lock v1 vectors: wrap envelopes", () => {
  for (const [name, entry] of Object.entries(vectors.wrap_envelopes.cases)) {
    it(`seals and opens the ${name} envelope byte for byte`, async () => {
      // The vector's case names are the module's wrap purposes.
      const purpose = name as WrapPurpose;
      const ikm = bytes(entry.key_input_hex);
      assert.equal(hex(wrapAad(purpose, CELL, VERSION)), entry.additional_data_hex);
      const sealed = await sealWrap({
        purpose,
        ikm,
        root: bytes(vectors.wrap_envelopes.plaintext_root_hex),
        cellId: CELL,
        version: VERSION,
        nonce: bytes(entry.nonce_hex),
      });
      assert.equal(sealed.length, vectors.wrap_envelopes.envelope_length_bytes);
      assert.equal(hex(sealed), entry.envelope_hex);
      const opened = await openWrap({
        purpose,
        ikm,
        wrap: bytes(entry.envelope_hex),
        cellId: CELL,
        version: VERSION,
      });
      assert.equal(hex(opened!), vectors.wrap_envelopes.plaintext_root_hex);
    });
  }

  for (const negative of vectors.wrap_envelopes.negative_cases) {
    it(`refuses ${negative.name} at the ${negative.expected_failure_stage} stage`, async () => {
      // The recovery and contact vectors share the code bytes; every negative case derives from the recovery code.
      const ikm = bytes(vectors.codes.recovery.bytes_hex);
      assert.equal(
        hex(wrapAad(negative.purpose, negative.cell_id, negative.key_version)),
        negative.additional_data_hex
      );
      const seen = await observeSubtle(() =>
        openWrap({
          purpose: negative.purpose,
          ikm,
          wrap: bytes(negative.envelope_hex),
          cellId: negative.cell_id,
          version: negative.key_version,
        })
      );
      assert.equal(seen.result, null);
      if (negative.expected_failure_stage === "authentication") {
        // The envelope was well formed, so AES-GCM ran and rejected the tag.
        assert.deepEqual(
          { imports: seen.imports, decrypts: seen.decrypts, rejected: seen.rejected },
          { imports: 1, decrypts: 1, rejected: 1 }
        );
      } else {
        // A length or format-byte refusal stops before any key is derived or AES-GCM is called.
        assert.deepEqual(
          { imports: seen.imports, decrypts: seen.decrypts },
          { imports: 0, decrypts: 0 }
        );
      }
    });
  }

  it("carries the envelope as unpadded base64url and refuses the padded form before decoding", () => {
    const { transport } = vectors.wrap_envelopes;
    assert.equal(base64url(bytes(transport.envelope_hex)), transport.unpadded_base64url);
    assert.equal(hex(fromBase64url(transport.unpadded_base64url)), transport.envelope_hex);
    for (const refused of transport.refused_cases) {
      assert.throws(
        () => fromBase64url(refused.transport),
        Error,
        `${refused.name} must be refused`
      );
    }
  });
});

describe("tenant-lock v1 vectors: password", () => {
  const { password } = vectors;
  const salt = bytes(password.argon2id.salt_hex);
  const params = { memoryKiB: 65_536, iterations: 3, parallelism: 4 };

  it("normalises to NFKC, derives the Argon2id output and the check key pair", async () => {
    assert.notEqual(password.composed_input, password.decomposed_input);
    for (const typed of [password.decomposed_input, password.composed_input]) {
      assert.equal(
        Buffer.from(typed.normalize("NFKC")).toString("hex"),
        password.normalised_utf8_hex
      );
      const output = await passwordArgon2(typed, salt, params);
      assert.equal(hex(output), password.argon2id.output_hex);
      const seed = passwordCheckSeed(output, CELL, VERSION);
      assert.equal(hex(seed), password.check_seed_hex);
      assert.equal(hex(await getPublicKeyAsync(seed)), password.check_public_key_hex);
    }
  });

  it("enrols the check public key, signs the check message and opens the wrap through the module", async () => {
    const challenge = bytes(password.check_message.challenge_hex);
    assert.equal(hex(passwordCheckMessage(challenge, CELL)), password.check_message.message_hex);
    const enrolled = await enrolPassword({
      password: password.composed_input,
      salt,
      root: ROOT,
      cellId: CELL,
      version: VERSION,
    });
    assert.equal(enrolled.checkPublicKey, base64url(bytes(password.check_public_key_hex)));

    const unlock = await preparePasswordUnlock({
      password: password.decomposed_input,
      cellId: CELL,
      version: VERSION,
      challenge: { ...ARGON2_V1, salt: base64url(salt), challenge: base64url(challenge) },
    });
    assert.notEqual(unlock, null);
    assert.equal(unlock!.signature, base64url(bytes(password.check_message.signature_hex)));
    const root = await unlock!.open({
      wrap: base64url(bytes(vectors.wrap_envelopes.cases.password!.envelope_hex)),
      keyCheckValue: base64url(bytes(vectors.root_derived_keys.key_check.value_hex)),
    });
    assert.equal(hex(root!), vectors.deterministic_inputs.root_key_hex);
  });

  for (const entry of password.compatibility_cases) {
    it(`derives the ${entry.name} password through NFKC, not NFC`, async () => {
      assert.equal(entry.must_differ_from_nfc, true);
      assert.notEqual(entry.normalised_utf8_hex, entry.nfc_utf8_hex);
      assert.equal(
        Buffer.from(entry.input.normalize("NFKC")).toString("hex"),
        entry.normalised_utf8_hex
      );
      const output = await passwordArgon2(entry.input, salt, params);
      assert.equal(hex(output), entry.argon2id_output_hex);
      assert.notEqual(hex(output), entry.nfc_argon2id_output_hex);
      const seed = passwordCheckSeed(output, CELL, VERSION);
      assert.equal(hex(seed), entry.check_seed_hex);
      assert.equal(hex(await getPublicKeyAsync(seed)), entry.check_public_key_hex);

      const enrolled = await enrolPassword({
        password: entry.input,
        salt,
        root: ROOT,
        cellId: CELL,
        version: VERSION,
      });
      assert.equal(enrolled.checkPublicKey, base64url(bytes(entry.check_public_key_hex)));
      // The wrap key is private to the module: open the enrolled envelope with the vector's key.
      const wrap = fromBase64url(enrolled.wrap);
      const decipher = createDecipheriv(
        "aes-256-gcm",
        bytes(entry.wrap_key_hex),
        wrap.subarray(1, 13)
      );
      decipher.setAAD(wrapAad("password", CELL, VERSION));
      decipher.setAuthTag(wrap.subarray(45));
      const opened = Buffer.concat([decipher.update(wrap.subarray(13, 45)), decipher.final()]);
      assert.equal(opened.toString("hex"), vectors.deterministic_inputs.root_key_hex);

      const unlock = await preparePasswordUnlock({
        password: entry.input,
        cellId: CELL,
        version: VERSION,
        challenge: {
          ...ARGON2_V1,
          salt: base64url(salt),
          challenge: base64url(new Uint8Array(32)),
        },
      });
      const root = await unlock!.open({
        wrap: enrolled.wrap,
        keyCheckValue: base64url(bytes(vectors.root_derived_keys.key_check.value_hex)),
      });
      assert.equal(hex(root!), vectors.deterministic_inputs.root_key_hex);
    });
  }

  it("never trims whitespace from the password", async () => {
    for (const entry of password.whitespace_cases) {
      assert.equal(entry.must_differ_from_trimmed, true);
      const output = await passwordArgon2(entry.input, salt, params);
      assert.equal(hex(output), entry.argon2id_output_hex, entry.name);
      assert.notEqual(hex(output), entry.trimmed_argon2id_output_hex, entry.name);
      assert.equal(hex(passwordCheckSeed(output, CELL, VERSION)), entry.check_seed_hex, entry.name);
    }
  });

  for (const entry of password.upper_bound_cases) {
    it(`derives the ${entry.name} password with every bound inclusive`, async () => {
      const bounds = password.accepted_parameter_bounds;
      const stored = {
        memoryKiB: entry.memory_cost_kib,
        iterations: entry.iterations,
        parallelism: entry.lanes,
      };
      assert.equal(entry.must_accept, true);
      assert.deepEqual(
        [stored.memoryKiB, stored.iterations, stored.parallelism],
        [bounds.memory_cost_kib[1], bounds.iterations[1], bounds.lanes[1]]
      );
      const entrySalt = bytes(entry.salt_hex);
      assert.equal(argon2ParametersAccepted(stored, entrySalt), true);
      assert.equal(entry.input.normalize("NFKC"), entry.normalised_input);
      const output = await passwordArgon2(entry.input, entrySalt, stored);
      assert.equal(hex(output), entry.argon2id_output_hex);
      assert.equal(hex(passwordCheckSeed(output, CELL, VERSION)), entry.check_seed_hex);
    });
  }

  it("accepts each stored row the vectors say is valid", () => {
    // A whole-number float such as 65536.0 parses to the same JavaScript number as 65536, so it is
    // the integer to the module; the row carries no version or output length to check here.
    for (const row of password.accepted_row_cases) {
      assert.equal(row.must_accept, true, row.name);
      const stored = {
        memoryKiB: row.parameters.memory_cost_kib,
        iterations: row.parameters.iterations,
        parallelism: row.parameters.lanes,
      };
      assert.equal(
        argon2ParametersAccepted(stored, new Uint8Array(row.parameters.salt_length)),
        true,
        row.name
      );
    }
  });

  it("accepts the bounds and refuses each parameter outside them before deriving", async () => {
    const bounds = password.accepted_parameter_bounds;
    for (const memoryKiB of bounds.memory_cost_kib)
      for (const iterations of bounds.iterations)
        for (const parallelism of bounds.lanes)
          assert.equal(
            argon2ParametersAccepted({ memoryKiB, iterations, parallelism }, salt),
            true
          );

    // The module fixes the Argon2id version at 0x13 and the output at 32 bytes; neither is a stored
    // parameter it could be handed, so those refusals are structural and have no input to test.
    const structural = new Map<string, "version" | "output_length">([
      ["obsolete_version", "version"],
      ["version_null", "version"],
      ["output_length_31", "output_length"],
      ["output_length_33", "output_length"],
      ["output_length_null", "output_length"],
    ]);
    // A name that left the fixture would match nothing and pass silently, so each must still be there.
    for (const name of structural.keys())
      assert.ok(
        password.refused_parameter_cases.some((refusal) => refusal.name === name),
        `${name} is no longer in the fixture`
      );
    const fixed = { version: 19, output_length: 32 };
    for (const refusal of password.refused_parameter_cases) {
      const field = structural.get(refusal.name);
      if (field !== undefined) {
        assert.notEqual(refusal.parameters[field], fixed[field], refusal.name);
        continue;
      }
      // A row can hold a string or a fraction, or leave a field out; the cast hands the module
      // what the stored row would hold, which its type does not allow.
      const stored = {
        memoryKiB: refusal.parameters.memory_cost_kib,
        iterations: refusal.parameters.iterations,
        parallelism: refusal.parameters.lanes,
      } as Argon2Parameters;
      // A row with no salt length is a row with no salt.
      const badSalt = new Uint8Array(refusal.parameters.salt_length ?? 0);
      assert.equal(argon2ParametersAccepted(stored, badSalt), false, refusal.name);
      // Refused before deriving: a derivation at 8 MiB or with 1 lane would have returned a key.
      await assert.rejects(
        passwordArgon2("password", badSalt, stored),
        /parameters refused/,
        refusal.name
      );
      const unlock = await preparePasswordUnlock({
        password: "password",
        cellId: CELL,
        version: VERSION,
        challenge: {
          ...stored,
          salt: base64url(badSalt),
          challenge: base64url(new Uint8Array(32)),
        },
      });
      assert.equal(unlock, null, refusal.name);
    }
  });
});

describe("tenant-lock v1 vectors: codes", () => {
  const recovery = vectors.codes.recovery;
  const contact = vectors.codes.contact;

  it("mints the grouped code from its bytes", () => {
    for (const entry of [recovery, contact]) {
      assert.equal(
        mintCode(() => bytes(entry.bytes_hex)),
        entry.code
      );
    }
  });

  for (const entry of vectors.codes.accepted_normalisation_cases) {
    it(`accepts the ${entry.name} typed form`, () => {
      assert.equal(hex(decodeCode(entry.typed)!), entry.decoded_bytes_hex);
    });
  }

  for (const entry of vectors.codes.refused) {
    it(`refuses the ${entry.name} code before any wrap is opened`, async () => {
      assert.equal(decodeCode(entry.code), null);
      const envelope = vectors.wrap_envelopes.cases.recovery_code!.envelope_hex;
      const seen = await observeSubtle(() =>
        openCodeWrap({
          kind: "recovery",
          typed: entry.code,
          wrap: base64url(bytes(envelope)),
          keyCheckValue: base64url(bytes(vectors.root_derived_keys.key_check.value_hex)),
          cellId: CELL,
          rootKeyVersion: VERSION,
        })
      );
      assert.equal(seen.result, null);
      assert.deepEqual(
        { imports: seen.imports, decrypts: seen.decrypts },
        { imports: 0, decrypts: 0 }
      );
    });
  }

  for (const [kind, entry, envelope] of [
    ["recovery", recovery, vectors.wrap_envelopes.cases.recovery_code!],
    ["contact", contact, vectors.wrap_envelopes.cases.contact_code!],
  ] as const) {
    it(`opens the ${kind} code wrap from a typed code and the saved-code key-check value`, async () => {
      const opened = await openCodeWrap({
        kind,
        typed: entry.code.toLowerCase().replaceAll("-", " "),
        wrap: base64url(bytes(envelope.envelope_hex)),
        keyCheckValue: base64url(bytes(vectors.root_derived_keys.key_check.value_hex)),
        cellId: CELL,
        rootKeyVersion: VERSION,
      });
      assert.equal(hex(opened!), vectors.deterministic_inputs.root_key_hex);
    });

    it(`writes the ${kind} code file byte for byte and reads only its Code line`, () => {
      assert.equal(codeFileName(kind), entry.file_name);
      const text = codeFileText({
        kind,
        email: "owner@example.invalid",
        code: entry.code,
        created: new Date("2026-01-02T12:00:00Z"),
      });
      assert.equal(text, entry.file_text);
      assert.equal(codeFromFile(entry.file_text), entry.code);
      assert.equal(codeFromFile(entry.file_text.replaceAll("\n", "\r\n")), entry.code);
    });
  }
});

/** Counts the WebCrypto calls a wrap operation makes, to tell which stage refused. */
async function observeSubtle<T>(
  run: () => Promise<T>
): Promise<{ result: T; imports: number; decrypts: number; rejected: number }> {
  const subtle = crypto.subtle as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  const originalImport = subtle.importKey!;
  const originalDecrypt = subtle.decrypt!;
  const seen = { imports: 0, decrypts: 0, rejected: 0 };
  subtle.importKey = function (this: unknown, ...args: unknown[]) {
    seen.imports += 1;
    return originalImport.apply(crypto.subtle, args);
  };
  subtle.decrypt = async function (this: unknown, ...args: unknown[]) {
    seen.decrypts += 1;
    try {
      return await originalDecrypt.apply(crypto.subtle, args);
    } catch (error) {
      seen.rejected += 1;
      throw error;
    }
  };
  try {
    return { result: await run(), ...seen };
  } finally {
    delete (subtle as Record<string, unknown>).importKey;
    delete (subtle as Record<string, unknown>).decrypt;
  }
}

/** A browser with one passkey whose PRF returns `prfOutput`; records each request URL. */
function stubBrowser(input: { prfOutput: Uint8Array; onFetch: (url: string) => void }): () => void {
  const names = ["fetch", "document", "navigator", "PublicKeyCredential", "window"] as const;
  const originals = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  const define = (name: string, value: unknown) =>
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  const authenticatorData = new Uint8Array(37);
  authenticatorData[32] = 0x05; // user present and user verified
  define("PublicKeyCredential", function PublicKeyCredential() {});
  define("document", { cookie: "" });
  define("window", { location: { pathname: "/exomem/home" } });
  define("navigator", {
    credentials: {
      get: async () => ({
        id: "Y3JlZGVudGlhbA",
        rawId: new Uint8Array(1).buffer,
        type: "public-key",
        authenticatorAttachment: null,
        response: {
          authenticatorData: authenticatorData.buffer,
          clientDataJSON: new Uint8Array(1).buffer,
          signature: new Uint8Array(1).buffer,
        },
        getClientExtensionResults: () => ({
          prf: { results: { first: Uint8Array.from(input.prfOutput).buffer } },
        }),
      }),
    },
  });
  define("fetch", async (url: string) => {
    input.onFetch(url);
    const body = JSON.stringify({
      success: true,
      options: {
        challenge: "Y2hhbGxlbmdl",
        allowCredentials: [{ id: "Y3JlZGVudGlhbA", type: "public-key" }],
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  });
  return () => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  };
}
