import { randomBytes } from "node:crypto";
import type { SigningInBrowser } from "../recorded-browsers";

/** A browser that signs in: a new one each time, unless the test passes the token that it holds. */
export const testBrowser = (known: Partial<SigningInBrowser> = {}): SigningInBrowser => ({
  token: randomBytes(32).toString("base64url"),
  userAgent: null,
  deviceCookie: null,
  ...known,
});
