/**
 * A recovery shuts out whoever holds a lost device. An access token lives on for its 15 minutes, so
 * the two routes that could still end the account or open its web page ask whether the person has
 * recovered since. `pg-sql-driver.integration.test.ts` proves the question itself.
 */

import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import type { NextRequest } from "next/server";
import * as ed from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";

ed.hashes.sha512 = (msg: Uint8Array) => sha512(msg);
ed.hashes.sha512Async = async (msg: Uint8Array) => sha512(msg);

const SEED_HEX = "6d".repeat(32);
const KID = "hb-test-kid-after-recovery";
const OWNER = "u-recovered";

let recovered = false;
let deleted: string[] = [];

before(() => {
  process.env.ENDSTATE_JWT_PRIVATE_KEY_HEX = SEED_HEX;
  process.env.ENDSTATE_JWT_ACTIVE_KID = KID;
  process.env.ENDSTATE_OIDC_ISSUER_URL = "https://test.substratesystems.io";
});

beforeEach(async () => {
  recovered = false;
  deleted = [];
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
      getSubscriptionStatus: async () => "active",
      findUserById: async () => null,
      recoveredSince: async () => recovered,
      burnBrowserSessionJti: async () => true,
      insertAccountSession: async () => true,
      findAccountSession: async () => null,
      deleteAccountSession: async () => undefined,
    },
  });
  mock.module("../account-deletion", {
    namedExports: {
      deleteAccount: async (userId: string) => {
        deleted.push(userId);
        return { deleted: true, paddleCancelled: true, r2PrefixForPurge: `users/${userId}/` };
      },
    },
  });
});

afterEach(() => mock.reset());

async function signed(method: string): Promise<NextRequest> {
  const { mintAccessToken } = await import("../jwt");
  const { token } = await mintAccessToken({ userId: OWNER, subscriptionStatus: "active" });
  return new Request("https://test.local/api", {
    method,
    headers: { authorization: `Bearer ${token}` },
  }) as unknown as NextRequest;
}

describe("an access token from before a recovery", () => {
  it("neither deletes the account nor opens its web page", async () => {
    const account = await import("../../../app/api/account/route");
    const handoff = await import("../../../app/api/auth/browser-session/route");

    recovered = true;
    const refused = [
      await account.DELETE(await signed("DELETE")),
      await handoff.POST(await signed("POST")),
    ];
    for (const response of refused) {
      assert.equal(response.status, 401);
      const body = (await response.json()) as { error: { code: string } };
      assert.equal(body.error.code, "TOKEN_EXPIRED");
    }
    assert.deepEqual(deleted, []);

    recovered = false;
    assert.equal((await handoff.POST(await signed("POST"))).status, 200);
    assert.equal((await account.DELETE(await signed("DELETE"))).status, 200);
    assert.deepEqual(deleted, [OWNER]);
  });
});
