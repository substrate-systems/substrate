import assert from "node:assert/strict";
import { it } from "node:test";
import { belongsOnHome, setupScreen } from "../setup-screen";

it("says the Exomem is ready only once its cell is, and shows progress until then", () => {
  // "Add Exomem to your assistant" opens with "Your Exomem is ready."
  assert.equal(setupScreen("connect", "ready"), "choose");
  assert.equal(setupScreen("connect", "preparing"), "preparing");
  assert.equal(setupScreen("connect-read-only", "degraded"), "preparing");
});

it("sends a memory that is not starting for the first time to Home, except after a checkout", () => {
  for (const code of [
    "CELL_RETURNING",
    "CELL_PAUSED_FOR_EXPORT",
    "CELL_PAUSED_FOR_HOLD",
    "CELL_NOT_READY",
  ] as const) {
    assert.equal(belongsOnHome("preparing", { code }, false), true, code);
    assert.equal(belongsOnHome("preparing", { code }, true), false, `${code} after a checkout`);
  }
  for (const code of ["CELL_PREPARING", "TENANT_PREPARING"] as const)
    assert.equal(belongsOnHome("preparing", { code }, false), false, code);
  // An unpaid, stopped or running account keeps its own step.
  assert.equal(belongsOnHome("subscribe", { code: "PAYMENT_REQUIRED" }, false), false);
  assert.equal(belongsOnHome("paused", { code: "EXOMEM_SUSPENDED" }, false), false);
  assert.equal(belongsOnHome("choose", { code: "CELL_READY" }, false), false);
});
