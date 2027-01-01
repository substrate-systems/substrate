import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { browserName } from "../browser-name";

describe("the name of a browser in the new-browser email", () => {
  for (const [expected, userAgent] of [
    [
      "Chrome on Windows",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    ],
    [
      "Safari on iOS",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
    ],
    ["Firefox on Android", "Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0"],
    [
      "Microsoft Edge on Windows",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0",
    ],
    ["Firefox on Linux", "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"],
    [
      "Samsung Internet for Android",
      "Mozilla/5.0 (Linux; Android 15; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36",
    ],
  ] as const) {
    it(`says ${expected}`, () => assert.equal(browserName(userAgent), expected));
  }

  // The caller writes the header, so text in it must never reach the owner's email.
  it("shows nothing that the caller wrote", () => {
    for (const userAgent of [
      null,
      "",
      "Your account is locked. Go to https://attacker.example to unlock it",
      "Call-This-Number/1.0 (see attacker.example)",
      "attacker.example/140.0 (Visit attacker.example now)",
    ]) {
      assert.equal(browserName(userAgent), null, String(userAgent));
    }
    for (const userAgent of [
      "Mozilla/5.0 (Visit attacker.example) Gecko/20100101 Firefox/140.0",
      "Mozilla/5.0 (X11; attacker.example) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 attacker.example/1",
    ]) {
      assert.doesNotMatch(browserName(userAgent) ?? "", /attacker|example|Visit/);
    }
  });

  // The library names these. The owner could take one for an app that they connected.
  it("names no crawler and no AI agent", () => {
    for (const userAgent of [
      "Claude-User/1.0",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; ChatGPT-User/1.0; +https://openai.com/bot)",
    ]) {
      assert.equal(browserName(userAgent), null, userAgent);
    }
  });

  it("reads only the start of a very long header", () => {
    const started = performance.now();
    assert.equal(browserName(`${"x".repeat(1_000_000)} Firefox/140.0`), null);
    assert.ok(performance.now() - started < 1_000);
  });
});
