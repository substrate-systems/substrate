/**
 * What a person whose subscription has lapsed can still do, through the real routes and the real
 * gate. `subscription-gating.test.ts` proves the two gates; this file proves which gate these three
 * routes use. Storage is replaced, because the question is whether a request reaches it at all.
 */

import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import type { NextRequest } from "next/server";
import * as ed from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";

ed.hashes.sha512 = (msg: Uint8Array) => sha512(msg);
ed.hashes.sha512Async = async (msg: Uint8Array) => sha512(msg);

const SEED_HEX = "5c".repeat(32);
const KID = "hb-test-kid-lapsed-routes";
const OWNER = "u-lapsed";

let storageCalls: string[] = [];

before(() => {
  process.env.ENDSTATE_JWT_PRIVATE_KEY_HEX = SEED_HEX;
  process.env.ENDSTATE_JWT_ACTIVE_KID = KID;
  process.env.ENDSTATE_OIDC_ISSUER_URL = "https://test.substratesystems.io";
  delete process.env.HOSTED_BACKUP_TEST_EMAIL_PATTERN;
});

beforeEach(async () => {
  storageCalls = [];
  const publicKey = await ed.getPublicKeyAsync(Buffer.from(SEED_HEX, "hex"));
  mock.module("../db", {
    namedExports: {
      getActiveAndRecentlyRetiredSigningKeys: async () => [
        {
          kid: KID,
          public_key: publicKey,
          algorithm: "EdDSA",
          created_at: new Date().toISOString(),
          retired_at: null,
        },
      ],
      getSubscriptionStatus: async () => "grace",
      getRecoveryGeneration: async () => 0,
      findUserById: async () => null,
    },
  });
  const record =
    <T>(name: string, answer: T) =>
    async (input: { userId?: string }) => {
      storageCalls.push(`${name}:${input.userId}`);
      return answer;
    };
  mock.module("../storage", {
    namedExports: {
      listBackups: async () => [],
      listVersionsOwned: async () => [],
      createBackup: record("createBackup", { id: "b-1" }),
      createVersionWithUploads: record("createVersion", {
        versionId: "v-1",
        uploadUrls: [],
        requiresCommit: true,
      }),
      getDownloadUrls: record("download", [{ chunkIndex: 0, presignedUrl: "https://r2.test/0" }]),
    },
  });
});

afterEach(() => mock.reset());

async function signedPost(body: object): Promise<NextRequest> {
  const { mintAccessToken } = await import("../jwt");
  // The token still says `active`, as one minted before the payment failed does.
  const { token } = await mintAccessToken({ userId: OWNER, recoveryGeneration: 0, subscriptionStatus: "active" });
  return new Request("https://test.local/api/backups", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

describe("a lapsed subscription at the backup routes", () => {
  it("stores nothing new: neither a backup nor a version of one", async () => {
    const backups = await import("../../../app/api/backups/route");
    const versions = await import("../../../app/api/backups/[backupId]/versions/route");

    const backup = await backups.POST(await signedPost({ name: "laptop" }));
    const version = await versions.POST(
      await signedPost({
        encryptedManifest: Buffer.from("manifest").toString("base64"),
        chunkMetadata: [{ index: 0, encryptedSize: 1, sha256: "00".repeat(32) }],
      }),
      { params: Promise.resolve({ backupId: "b-1" }) }
    );

    assert.deepEqual([backup.status, version.status], [402, 402]);
    assert.deepEqual(storageCalls, []);
  });

  it("still gives the owner the download links of a stored version", async () => {
    const { POST } = await import(
      "../../../app/api/backups/[backupId]/versions/[versionId]/download-urls/route"
    );
    const response = await POST(await signedPost({ chunkIndices: [0] }), {
      params: Promise.resolve({ backupId: "b-1", versionId: "v-1" }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(storageCalls, [`download:${OWNER}`]);
  });
});
