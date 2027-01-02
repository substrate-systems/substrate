import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  BROWSER_CONNECT_MS,
  BROWSER_PASTE_MS,
  BROWSER_READ_MS,
  GATEWAY_WAIT_MS,
  HOME_CALL_MS,
  HOME_LIBRARY_MS,
  HOME_SAVE_MS,
} from "../gateway-wait";

/** A route's own limit. The renamed path repeats it, which routes.test.ts checks. */
function routeMs(route: string): number {
  const source = readFileSync(`src/app/api/exomem/cloud/${route}/route.ts`, "utf8");
  return Number(/^export const maxDuration = (\d+);$/m.exec(source)?.[1]) * 1000;
}

describe("the limits around a call that waits for a slot", () => {
  it("are each longer than the one inside", () => {
    // The calls of Home's server that a route makes one after the other, and the browser's limit.
    const routes: [string, number, number?][] = [
      ...["counts", "topics", "pages", "page"].map((name): [string, number, number] => [
        `library/${name}`,
        HOME_LIBRARY_MS,
        BROWSER_READ_MS,
      ]),
      ...["list", "fields", "rows", "groups", "number"].map((name): [string, number, number] => [
        `collections/${name}`,
        HOME_LIBRARY_MS,
        BROWSER_READ_MS,
      ]),
      ...["map", "search", "read"].map((name): [string, number] => [
        `viewer/${name}`,
        HOME_CALL_MS,
      ]),
      ["home/live", HOME_CALL_MS, BROWSER_READ_MS],
      ["home/whats-new", HOME_CALL_MS, BROWSER_READ_MS],
      ["home/filing/[importId]", HOME_CALL_MS, BROWSER_READ_MS],
      // A change reads the levels, sets one and may read them again.
      ["home/levels", 3 * HOME_CALL_MS],
      ["home/paste", HOME_SAVE_MS, BROWSER_PASTE_MS],
      // The other service has eight seconds to check the token first.
      ["home/source-connection", 8_000 + HOME_SAVE_MS, BROWSER_CONNECT_MS],
    ];
    for (const [route, callsMs, browserMs] of routes) {
      assert.ok(callsMs > GATEWAY_WAIT_MS, `${route}: a call outlasts the gateway's wait`);
      assert.ok(routeMs(route) > callsMs, `${route}: the route outlasts its calls`);
      if (browserMs) assert.ok(browserMs > callsMs, `${route}: the browser outlasts the calls`);
    }
  });
});
