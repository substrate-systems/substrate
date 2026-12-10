import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import {
  ceremonyArgumentHash as serverArgumentHash,
  ceremonyProofMessage as serverProofMessage,
  NO_KEYS_SIDE_RECORDS,
  verifyCeremonyProof,
  type CeremonyArguments,
} from "@/lib/exomem-hosted/ceremony-proof";
import type { ExomemSql } from "@/lib/exomem-hosted/db";
import {
  CEREMONY_OPERATIONS,
  isIssuedCeremonyOperation,
  type CeremonyOperation,
} from "@/lib/exomem/ceremony-protocol";
import { verifyEd25519 } from "@/lib/exomem-hosted/ed25519-verify";
import { proofValid } from "@/lib/exomem-hosted/tenant-lock";
import {
  ceremonyArgumentHash,
  ceremonyProofMessage,
  signCeremonyProof,
  signChosenCeremonyProof,
  type ChosenLockOperation,
  type LockCeremonyOperation,
} from "../ceremony";
import { base64url, ceremonyPublicKey, ceremonySeed, escrowRecipient } from "../lock-format";

const CELL = "abcdefghijklmn23";
const SESSION = "55555555-5555-4555-8555-555555555555";
const root = Uint8Array.from({ length: 32 }, (_, index) => index * 5 + 3);
const seed = ceremonySeed(root, CELL, 1);
const challenge = base64url(randomBytes(32));

async function recipient(): Promise<string> {
  return escrowRecipient(root, CELL, 1);
}

function passwordArguments(): CeremonyArguments["enrolLockWrap"] {
  return {
    method: "password",
    wrap: base64url(randomBytes(61).map((byte, index) => (index === 0 ? 1 : byte))),
    credentialId: null,
    prfSalt: null,
    password: {
      salt: base64url(randomBytes(16)),
      memoryKiB: 65_536,
      iterations: 3,
      parallelism: 4,
      checkPublicKey: base64url(randomBytes(32)),
    },
    codeKey: null,
  };
}

async function argumentsFor<O extends LockCeremonyOperation>(
  operation: O
): Promise<CeremonyArguments[O]> {
  if (operation === "registerCeremonyKey") {
    return {
      publicKey: randomBytes(32).toString("hex"),
      keyCheckValue: randomBytes(16).toString("hex"),
      rootKeyVersion: 1,
    } as CeremonyArguments[O];
  }
  if (operation === "firstTenantLockedStatement") {
    return {
      recipient: await recipient(),
      codeKeys: [
        { kind: "recovery", version: 2, publicKey: randomBytes(32).toString("hex") },
        { kind: "contact", version: 1, publicKey: randomBytes(32).toString("hex") },
      ],
    } as unknown as CeremonyArguments[O];
  }
  if (operation === "enrolLockWrap") return passwordArguments() as CeremonyArguments[O];
  if (operation === "removeLockWrap")
    return { wrapId: "66666666-6666-4666-8666-666666666666" } as CeremonyArguments[O];
  if (operation === "exportLockedCell") {
    return {
      exportId: "77777777-7777-4777-8777-777777777777",
      recipient: await recipient(),
      supersedesExportId: null,
    } as CeremonyArguments[O];
  }
  return {} as CeremonyArguments[O];
}

// Every lock row of the shared table, so an operation added there is checked here without an edit.
const LOCK_OPERATIONS = (Object.keys(CEREMONY_OPERATIONS) as CeremonyOperation[]).filter(
  (operation): operation is LockCeremonyOperation =>
    CEREMONY_OPERATIONS[operation].label.startsWith("lock/v1/")
);

describe("tenant-lock browser ceremony proof", () => {
  for (const operation of LOCK_OPERATIONS) {
    it(`matches the server's hash, message bytes and verification for ${operation}`, async () => {
      const args = await argumentsFor(operation);
      const argumentHash = ceremonyArgumentHash(operation, args);
      assert.equal(argumentHash, serverArgumentHash(operation, args));

      const now = Math.floor(Date.now() / 1000) - 1;
      const proof = await signCeremonyProof({
        operation,
        arguments: args,
        cellId: CELL,
        sessionId: SESSION,
        challenge,
        ceremonySeed: seed,
        now,
      });
      assert.equal(proof.iat, now);
      assert.equal(proof.exp, now + 300);

      const ours = ceremonyProofMessage({
        operation,
        argumentHash,
        cellId: CELL,
        sessionId: SESSION,
        challenge,
        iat: proof.iat,
        exp: proof.exp,
      });
      const server = serverProofMessage({
        op: operation,
        argumentHash,
        cell: CELL,
        sessionId: SESSION,
        challenge,
        iat: proof.iat,
        exp: proof.exp,
      });
      assert.deepEqual(Buffer.from(ours), server);

      const publicKey = await ceremonyPublicKey(root, CELL, 1);
      assert.equal(verifyEd25519(publicKey, ours, Buffer.from(proof.signature, "base64url")), true);
      if (isIssuedCeremonyOperation(operation)) {
        assert.equal(
          proofValid(Buffer.from(publicKey), {
            cellId: CELL,
            operation,
            arguments: args as never,
            sessionId: SESSION,
            proof,
          }),
          true
        );
      }
    });
  }

  // The server half of the chosen-challenge rows: the browser's challenge, times and signature pass
  // `verifyCeremonyProof` itself, and two ceremonies in a row each get their own one-use challenge.
  for (const operation of LOCK_OPERATIONS.filter(
    (row): row is ChosenLockOperation => !isIssuedCeremonyOperation(row)
  )) {
    it(`passes the server's verification for ${operation}, twice in a row`, async () => {
      const used = new Set<string>();
      const tx: ExomemSql = async (_strings, ...values) => {
        const digest = (values[0] as Buffer).toString("hex");
        if (used.has(digest)) return { rows: [] };
        used.add(digest);
        return { rows: [{ challenge_digest: values[0] }] };
      };
      const publicKey = Buffer.from(await ceremonyPublicKey(root, CELL, 1));
      const records = {
        ...NO_KEYS_SIDE_RECORDS,
        ceremonyPublicKey: async (_tx: ExomemSql, cell: string) =>
          cell === CELL ? publicKey : null,
      };
      const args = await argumentsFor(operation);
      for (let ceremony = 0; ceremony < 2; ceremony += 1) {
        const proof = await signChosenCeremonyProof({
          operation,
          arguments: args,
          cellId: CELL,
          sessionId: SESSION,
          ceremonySeed: seed,
          clock: { serverNow: new Date().toISOString(), readAt: Date.now() },
        });
        await verifyCeremonyProof(tx, {
          op: operation,
          args,
          sessionId: SESSION,
          cell: CELL,
          proof,
          records,
        });
      }
      assert.equal(used.size, 2);
    });
  }

  it("binds the proof to the session, cell, operation, arguments and challenge", async () => {
    const operation = "removeLockWrap" as const;
    const args = await argumentsFor(operation);
    const proof = await signCeremonyProof({
      operation,
      arguments: args,
      cellId: CELL,
      sessionId: SESSION,
      challenge,
      ceremonySeed: seed,
      now: Math.floor(Date.now() / 1000),
    });
    const publicKey = Buffer.from(await ceremonyPublicKey(root, CELL, 1));
    const base = { cellId: CELL, operation, arguments: args, sessionId: SESSION, proof };
    assert.equal(proofValid(publicKey, base), true);
    assert.equal(
      proofValid(publicKey, { ...base, sessionId: SESSION.replaceAll("5", "6") }),
      false
    );
    assert.equal(proofValid(publicKey, { ...base, cellId: "abcdefghijklmn24" }), false);
    assert.equal(
      proofValid(publicKey, {
        ...base,
        arguments: { wrapId: "77777777-7777-4777-8777-777777777777" },
      }),
      false
    );
    assert.equal(
      proofValid(publicKey, {
        ...base,
        proof: { ...proof, challenge: base64url(randomBytes(32)) },
      }),
      false
    );
  });
});
