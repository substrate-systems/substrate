import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NEW_BROWSER_SUBJECT, renderExomemNewBrowserEmail } from "../exomem-new-browser";

const HOME = "https://substratesystems.io/evermatter/home";

function email(known: Partial<Parameters<typeof renderExomemNewBrowserEmail>[0]> = {}) {
  return renderExomemNewBrowserEmail({
    browser: "Chrome on Windows",
    at: new Date("2026-10-14T06:20:00.000Z"),
    further: false,
    hasFactor: false,
    homeUrl: HOME,
    timeZone: "Europe/Tallinn",
    ...known,
  });
}

describe("the new-browser email", () => {
  it("says which browser signed in and when, and what to do in order", () => {
    const { subject, textContent } = email();
    assert.equal(subject, NEW_BROWSER_SUBJECT);
    let from = 0;
    for (const part of [
      "Chrome on Windows signed in to your Evermatter on 14 October, 09:20 (GMT+3). We don’t recognise this browser.",
      "If this was you, you don’t need to do anything.",
      "1. Change the password of this mailbox",
      "2. Open Home and sign in. In Settings, choose “Sign out everywhere”.",
      "3. Sign in again. Under Apps, disconnect every app, then connect yours again.",
      "A stranger’s app can look the same as yours.",
      "Or reply to this email.",
      "We send this when we don’t recognise a browser.",
    ]) {
      const at = textContent.indexOf(part, from);
      assert.ok(at >= from, `"${part}" is missing or out of order in:\n${textContent}`);
      from = at;
    }
    assert.doesNotMatch(textContent, /More browsers|all of these|passkey|authenticator|recovery/);
  });

  // A passkey that a stranger added signs them in after "Sign out everywhere", so the order counts.
  it("tells an account with a factor to remove unknown ones and replace the recovery code before it signs out everywhere", () => {
    const { textContent } = email({ hasFactor: true });
    assert.match(
      textContent,
      /remove every passkey and authenticator app that you don’t know, replace your recovery code, then choose “Sign out everywhere”/
    );
  });

  it("names the sign-in that queued a further email, and calls none of the others harmless", () => {
    const { textContent } = email({ browser: "Firefox on Android", further: true });
    assert.match(
      textContent,
      /If all of these were you, you don’t need to do anything\.\s+If not:\s+1\./
    );
    assert.doesNotMatch(textContent, /If this was you|If it wasn’t you/);
    assert.match(
      textContent,
      /Firefox on Android signed in to your Evermatter on 14 October, 09:20 \(GMT\+3\)\. We don’t recognise this browser\. More browsers may have signed in since then\./
    );
  });

  it("says so when the browser has no name that we know", () => {
    assert.match(email({ browser: null }).textContent, /A browser we could not name signed in/);
  });

  it("links to our own pages only, and to none that signs in", () => {
    const { textContent, htmlContent } = email();
    for (const url of textContent.match(/https?:\/\/[^\s)>"]+/g) ?? []) {
      assert.ok(url.startsWith("https://substratesystems.io/"), url);
    }
    for (const [, url] of htmlContent.matchAll(/href="([^"]+)"/g)) {
      assert.ok(/^(https:\/\/substratesystems\.io\/|mailto:)/.test(url!), url);
      assert.doesNotMatch(url!, /[?&#](token|code)=|sign-in/);
    }
  });
});
