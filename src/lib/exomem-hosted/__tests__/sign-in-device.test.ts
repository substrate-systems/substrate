import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SIGN_IN_DEVICE_TTL_SECONDS,
  knownSignInDevice,
  mintSignInDeviceCookie,
} from "../sign-in-device";

const KEY = Buffer.alloc(32, 7);
const TENANT = "22222222-2222-4222-8222-222222222222";
const ISSUED = new Date("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(ISSUED.getTime() + seconds * 1000);

describe("sign-in device cookie", () => {
  // A cookie that outlived its 400 days, or that claims to be issued in the future, must not keep
  // a browser out of the account's budget.
  it("knows a browser for 400 days from the sign-in, and not after, nor for a cookie from the future", () => {
    const cookie = mintSignInDeviceCookie(TENANT, { now: ISSUED, key: KEY });
    assert.ok(
      knownSignInDevice(cookie, TENANT, { now: at(SIGN_IN_DEVICE_TTL_SECONDS - 1), key: KEY })
    );
    assert.equal(
      knownSignInDevice(cookie, TENANT, { now: at(SIGN_IN_DEVICE_TTL_SECONDS), key: KEY }),
      null
    );
    assert.equal(knownSignInDevice(cookie, TENANT, { now: at(-3600), key: KEY }), null);
    // A rotated key makes every cookie unknown.
    assert.equal(
      knownSignInDevice(cookie, TENANT, { now: ISSUED, key: Buffer.alloc(32, 8) }),
      null
    );
  });
});
