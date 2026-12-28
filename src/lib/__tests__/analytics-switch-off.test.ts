import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";

const captured: string[] = [];
const posthog = {
  __loaded: true,
  capture: (event: string) => captured.push(event),
  set_config: () => {
    throw new Error("the SDK refused its new settings");
  },
};

before(() => mock.module("posthog-js", { defaultExport: posthog }));
after(() => mock.reset());

// The landing calls it before it passes an address on. Catches a fault in the SDK that keeps its
// queue alive, or that keeps a person from signing in.
it("ends analytics although the SDK throws", async (context) => {
  context.mock.method(console, "error", () => {});
  const analytics = await import("../analytics");
  analytics.markAnalyticsReady();
  assert.doesNotThrow(analytics.switchAnalyticsOff);
  assert.equal(posthog.__loaded, false);
  analytics.capture(analytics.AnalyticsEvent.DownloadClicked);
  assert.deepEqual(captured, []);
});
