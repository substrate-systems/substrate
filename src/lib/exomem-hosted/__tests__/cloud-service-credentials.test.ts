import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { issueCloudServiceCredentialAtomic } from "../cloud-service-credentials";
import { __setExomemTransactionForTests } from "../db";
import { digestSecret } from "../security";

// A request whose transaction PostgreSQL fails to break a lock cycle gets a retryable answer,
// not an unnamed 500 (design D5). The cycle itself needs two transactions and is not reproduced.

describe("Exomem Cloud service credential issuance, lock cycle", () => {
  before(() => {
    __setExomemTransactionForTests(async () => {
      throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    });
  });

  after(() => {
    __setExomemTransactionForTests(null);
  });

  it("answers a deadlock that PostgreSQL detects as a retryable 503", async () => {
    await assert.rejects(
      issueCloudServiceCredentialAtomic({
        tenantId: "018f2d91-7c42-7000-8000-000000000012",
        principal: "service:creator-platform",
        operatorPrincipalDigest: digestSecret("operator-test-principal"),
      }),
      { code: "SERVICE_CREDENTIAL_RETRY", status: 503, retryable: true, retryAfterMs: 3000 }
    );
  });
});
