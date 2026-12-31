import assert from "node:assert/strict";
import { afterEach, before, it, mock } from "node:test";

before(() => {
  mock.module("@/lib/paddle", { namedExports: { usePaddle: () => ({}) } });
});
afterEach(() => Reflect.deleteProperty(globalThis, "window"));

// The button of an ended, paused or suspended step, on setup and on consent.
for (const [offered, pathname, label, address] of [
  [true, "/exomem/setup", "Export your memory", "/exomem/home#your-data"],
  [true, "/authorize", "Export your memory", "/home#your-data"],
  [false, "/exomem/setup", "Go to Home", "/exomem/home"],
] as const) {
  it(`"${label}" on ${pathname} leads to ${address}`, async () => {
    const { exportMemoryAction } = await import("../account-actions");
    const visited: string[] = [];
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: { pathname, assign: (to: string) => visited.push(to) } },
    });
    const action = exportMemoryAction(offered);
    assert.equal(action.label, label);
    action.onClick();
    assert.deepEqual(visited, [address]);
  });
}
