import assert from "node:assert/strict";
import { afterEach, beforeEach, it, mock } from "node:test";
import { HostedBrowserError } from "@/lib/exomem-hosted/hosted-browser";
import { lostReply, postLockChange } from "../lock-request";

const original = Object.getOwnPropertyDescriptor(globalThis, "document");
beforeEach(() => {
  Object.defineProperty(globalThis, "document", { value: { cookie: "" }, configurable: true });
});
afterEach(() => {
  mock.restoreAll();
  if (original) Object.defineProperty(globalThis, "document", original);
  else Reflect.deleteProperty(globalThis, "document");
});

// Catches an ordinary error message for a change that the server may have saved.
for (const [kind, answer, lost] of [
  ["a server fault", () => Response.json({ error: { code: "FAULT" } }, { status: 500 }), true],
  ["a gateway's page", () => new Response("<html>", { status: 502 }), true],
  ["a finished change's cut-off reply", () => new Response('{"success":tr'), true],
  ["a refusal", () => Response.json({ error: { code: "REFUSED" } }, { status: 409 }), false],
  ["a refusal that can't be read", () => new Response('{"err', { status: 403 }), false],
] as const)
  it(`${kind} ${lost ? "leaves the outcome open" : "settles the change"}`, async () => {
    mock.method(globalThis, "fetch", async () => answer());
    await assert.rejects(postLockChange("/change", {}), (error) => {
      assert.equal(lostReply(error), lost);
      assert.equal(error instanceof HostedBrowserError, !lost);
      return true;
    });
  });
