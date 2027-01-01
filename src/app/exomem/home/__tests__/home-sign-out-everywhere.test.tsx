import assert from "node:assert/strict";
import { it } from "node:test";
import { act } from "react";
import { BILLING, home, NONE, OWNER } from "./home-fixture";

const PATH = "/api/evermatter/access/sign-out-everywhere";
const LABEL = "Sign out everywhere";

/** Settings, with an answer to the request. A press that should send nothing finds none. */
async function settings(answer?: () => Response) {
  const sent: string[] = [];
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "settings",
    intercept: (path, init) => {
      if (path !== PATH) return undefined;
      sent.push(init?.method ?? "GET");
      assert.ok(answer, "nothing may be sent yet");
      return Promise.resolve(answer());
    },
  });
  await page.until(() => page.button(LABEL), "the row");
  return { page, sent };
}

it("asks before it signs out everywhere, and Cancel gives the focus back", async () => {
  const { page, sent } = await settings();
  assert.match(page.text(), /Your browsersSigns out this browser too/);
  await page.click(LABEL);
  assert.match(page.text(), /Sign out everywhere\?/);
  assert.match(page.text(), /A stranger’s app can look the same as yours\./);
  const apps = [...document.querySelectorAll("a")].find((link) => link.textContent === "Apps");
  assert.match(apps?.getAttribute("href") ?? "", /\/apps$/);
  // One name for one action. "Sign out" alone is the page's own button, for this browser only.
  const row = page.button(LABEL)!.parentElement!;
  assert.deepEqual(
    [...row.querySelectorAll("button")].map((button) => button.textContent),
    ["Cancel", LABEL]
  );
  await page.click("Cancel");
  assert.match(page.text(), /Your browsersSigns out this browser too/);
  assert.equal(document.activeElement, page.button(LABEL));
  assert.deepEqual(sent, []);
});

for (const [what, answer] of [
  ["an error", () => Response.json({}, { status: 500 })],
  // Another tab signed out: the other browsers are still signed in, so this is no success.
  ["a session that ended", () => Response.json({}, { status: 401 })],
] as const) {
  it(`says that it did not finish after ${what}`, async () => {
    const { page, sent } = await settings(answer);
    await page.click(LABEL);
    await page.click(LABEL);
    await page.until(() => /That didn’t finish\./.test(page.text()), "the failure");
    assert.deepEqual(sent, ["POST"]);
    assert.equal(page.button(LABEL)?.disabled, false);
  });
}

it("offers no Cancel for a request that is on its way", async () => {
  let answer: (response: Response) => void = () => {};
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "settings",
    intercept: (path) =>
      path === PATH ? new Promise<Response>((resolve) => (answer = resolve)) : undefined,
  });
  await page.until(() => page.button(LABEL), "the row");
  await page.click(LABEL);
  await page.click(LABEL);
  assert.equal(page.button("Cancel")?.disabled, true);
  assert.ok(page.button("Signing out…"));
  await act(async () => answer(Response.json({}, { status: 500 })));
  await page.until(() => /That didn’t finish\./.test(page.text()), "the failure");
  assert.equal(page.button("Cancel")?.disabled, false);
});

it("leaves for the sign-in page when it is done", async (t) => {
  // JSDOM reports the navigation that it does not carry out.
  const error = t.mock.method(console, "error", () => {});
  const { page, sent } = await settings(() => Response.json({ success: true }));
  await page.click(LABEL);
  await page.click(LABEL);
  await act(async () => {});
  assert.deepEqual(sent, ["POST"]);
  assert.doesNotMatch(page.text(), /That didn’t finish/);
  const reports = error.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(
    reports.some((report) => /navigation/i.test(report)),
    reports.join("\n")
  );
});

it("is not offered to a reviewer", async () => {
  const page = await home(NONE, undefined, undefined, undefined, {
    page: "settings",
    intercept: (path) =>
      path === "/api/evermatter/account"
        ? Promise.resolve(
            Response.json({
              account: { ...OWNER, kind: "reviewer", monthlyUpdateEmail: null },
              billing: BILLING,
            })
          )
        : undefined,
  });
  await page.until(() => page.text().includes("Not on a reviewer account"), "the account");
  assert.equal(page.button(LABEL), undefined);
});
