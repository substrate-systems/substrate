import assert from "node:assert/strict";
import test from "node:test";
import { HostedBrowserError, appPagePathHere, friendlyHostedError } from "../hosted-browser";

test("app links follow the current product route form", (t) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const location = { pathname: "/authorize" };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location } });

  const consent = "/exomem/authorize?confirmation=example";
  assert.equal(appPagePathHere(consent), "/authorize?confirmation=example");
  location.pathname = "/exomem/authorize";
  assert.equal(appPagePathHere(consent), consent);
  location.pathname = "/checkout";
  assert.equal(appPagePathHere(consent), consent);
});

test("an expired sign-in link says which of the two happened and what to do", () => {
  // Links last 15 minutes and work once. The bare cell message, "the access
  // link is invalid or unavailable", named neither the cause nor the cure, so a
  // stale link read as a broken product.
  const message = friendlyHostedError(
    new HostedBrowserError(
      { code: "ACCESS_TOKEN_INVALID", message: "the access link is invalid" },
      401
    )
  );
  assert.match(message, /expired or was already used/);
  assert.match(message, /Enter your email/);
});
