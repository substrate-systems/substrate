import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { exomemErrors } from "../errors";
import { setOperationalEventSinkForTests } from "../observability";
import { factorRoute, json } from "../sign-in-factor-routes";

let events: Record<string, unknown>[] = [];

function request(origin: string): Request {
  return new Request("https://example.test/api/exomem/access/factors/app", {
    method: "POST",
    headers: { host: "example.test", origin, "content-type": "application/json" },
    body: "{}",
  });
}

describe("factor route guard", () => {
  beforeEach(() => {
    events = [];
    setOperationalEventSinkForTests((line) => events.push(JSON.parse(line)));
  });
  afterEach(() => setOperationalEventSinkForTests(null));

  it("refuses a cross-site request before the handler runs, and records the route's timing either way", async () => {
    let ran = 0;
    const handle = async (requestId: string) => {
      ran += 1;
      return json({}, requestId);
    };
    const crossSite = await factorRoute(request("https://attacker.example"), "factors.app.enrol", { sameOrigin: true }, handle);
    assert.equal(crossSite.status, 403);
    assert.equal(ran, 0);
    const sameSite = await factorRoute(request("https://example.test"), "factors.app.enrol", { sameOrigin: true }, handle);
    assert.equal(sameSite.status, 200);
    assert.equal(sameSite.headers.get("cache-control"), "no-store");
    assert.equal(ran, 1);
    const served = events.filter((event) => event.event === "access.factor_route.served");
    assert.deepEqual(
      served.map((event) => [event.outcome, event.requestClass, typeof event.durationBucket]),
      [
        ["denied", "factors.app.enrol", "string"],
        ["succeeded", "factors.app.enrol", "string"],
      ]
    );
  });

  it("answers a refusal with its safe error body and no cache", async () => {
    const response = await factorRoute(request("https://example.test"), "factors.check.app", { sameOrigin: true }, async () => {
      throw exomemErrors.factorCheckRequired();
    });
    const body = await response.json();
    assert.equal(body.success, false);
    assert.equal(body.error.code, "FACTOR_CHECK_REQUIRED");
    assert.equal(response.headers.get("cache-control"), "no-store");
  });
});
