import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import type { NextRequest } from "next/server";

function request(): NextRequest {
  return new Request("https://example.test/api/exomem/access/reset/cancel/code-key", {
    method: "POST",
    headers: {
      host: "example.test",
      origin: "https://example.test",
      "content-type": "application/json",
      "x-forwarded-for": "203.0.113.7",
    },
    body: JSON.stringify({ email: "owner@example.test", challenge: "x".repeat(43), signatures: [] }),
  }) as NextRequest;
}

describe("cancel code-key route's network lane", () => {
  before(async () => {
    const ceremonyProof = await import("@/lib/exomem-hosted/ceremony-proof");
    mock.module("@/lib/exomem-hosted/ceremony-proof", {
      namedExports: {
        ...ceremonyProof,
        keysSideRecords: { ...ceremonyProof.keysSideRecords, wired: true },
      },
    });
    const rateLimit = await import("@/lib/exomem-hosted/rate-limit");
    mock.module("@/lib/exomem-hosted/rate-limit", {
      namedExports: { ...rateLimit, takeExomemRateLimit: async () => false },
    });
  });
  after(() => mock.reset());

  it("refuses even a right signature once the network's lane is spent", async () => {
    const { POST } = await import("../route");
    const response = await POST(request());
    assert.equal(response.status, 429);
    const body = await response.json();
    assert.equal(body.success, false);
    // The lane refuses before the signature is read, from that network — the owner then
    // cancels from another network or by a passkey sign-in on Home.
  });
});
