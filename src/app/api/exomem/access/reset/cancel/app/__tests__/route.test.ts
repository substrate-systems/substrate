import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { NextRequest } from "next/server";

function request(origin: string): NextRequest {
  return new Request("https://example.test/api/exomem/access/reset/cancel/app", {
    method: "POST",
    headers: { host: "example.test", origin, "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@example.test", code: "123456", nextCode: "654321" }),
  }) as NextRequest;
}

describe("cancel app route origin guard", () => {
  it("refuses a cross-site POST before the handler runs", async () => {
    const { POST } = await import("../route");
    const response = await POST(request("https://attacker.example"));
    assert.equal(response.status, 403);
    const body = await response.json();
    assert.equal(body.success, false);
  });
});
