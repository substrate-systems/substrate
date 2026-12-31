import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { serverRefused } from "@/lib/exomem-hosted/hosted-browser";
import { savePasskey } from "../factor-api";

// The flow tells the passkey provider to drop a passkey only when the server refused it. After any
// other failure the server may hold the passkey, and dropping it would cost the person that key.
type Registration = Parameters<typeof savePasskey>[0]["response"];

async function saveError(answer: () => Promise<Response>): Promise<unknown> {
  mock.method(globalThis, "fetch", answer);
  return savePasskey({
    response: {} as Registration,
    kind: "passkey",
    recoveryCodeKey: null,
  }).then(
    () => assert.fail("the save must fail"),
    (error: unknown) => error
  );
}

const refusal = (status: number) => async () =>
  Response.json({ success: false, error: { code: "REFUSED", message: "No." } }, { status });

describe("whether the server refused a passkey", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  beforeEach(() => {
    Object.defineProperty(globalThis, "document", { value: { cookie: "" }, configurable: true });
  });
  afterEach(() => {
    mock.restoreAll();
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  });

  it("says yes for a refusal", async () => {
    assert.equal(serverRefused(await saveError(refusal(409))), true);
  });

  it("says no after a server fault", async () => {
    assert.equal(serverRefused(await saveError(refusal(502))), false);
  });

  it("says no when no answer came", async () => {
    const error = await saveError(async () => {
      throw new TypeError("fetch failed");
    });
    assert.equal(serverRefused(error), false);
  });

  it("says no when the reply to a finished save was cut off", async () => {
    const error = await saveError(async () => new Response('{"success":true,"passk'));
    assert.equal(serverRefused(error), false);
  });
});
