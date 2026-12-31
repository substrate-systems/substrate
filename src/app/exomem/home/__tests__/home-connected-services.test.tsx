import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { home, NONE } from "./home-fixture";

const SOUNDIIZ = "/api/evermatter/cloud/home/soundiiz";
const LISTENING = "/api/evermatter/cloud/home/source-connection";
const HEADING = "Connected services";

type Answer = { status?: number; body: unknown } | "lost";
const OFF: Answer = { body: { state: "off" } };
const ON: Answer = { body: { state: "on" } };
const NOT_OFFERED: Answer = { status: 404, body: {} };
const FAILED: Answer = { status: 500, body: { error: { code: "INTERNAL" } } };

/** Home with a stand-in for the switch's route: `reads` and `answers` are used in order. */
async function services(reads: Answer[], answers: Answer[] = [], listening: Answer = NOT_OFFERED) {
  const posts: unknown[] = [];
  const next = (queue: Answer[]): Promise<Response> => {
    const answer = queue.length > 1 ? queue.shift()! : queue[0];
    return answer === "lost"
      ? Promise.reject(new Error("offline"))
      : Promise.resolve(Response.json(answer.body, { status: answer.status ?? 200 }));
  };
  const page = await home(NONE, undefined, undefined, undefined, {
    channelOn: true,
    intercept(path, init) {
      if (path === LISTENING) return next([listening]);
      if (path !== SOUNDIIZ) return;
      if (init?.method !== "POST") return next(reads);
      posts.push(JSON.parse(String(init.body)));
      return next(answers);
    },
  });
  const control = () =>
    [...page.dom.window.document.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (element) => element.textContent?.startsWith("Send playlists to Soundiiz")
    );
  const state = () => control()?.getAttribute("aria-checked") ?? null;
  const press = () =>
    act(async () => {
      control()!.click();
    });
  const shown = () => page.until(control, "the switch");
  const heading = () =>
    [...page.dom.window.document.querySelectorAll("section:not([hidden]) > h2")].some(
      (element) => element.textContent === HEADING
    );
  const calls = () => page.requests.filter((path) => path === SOUNDIIZ).length;
  return { ...page, posts, control, state, press, shown, heading, calls };
}

describe("Home's connected services", () => {
  it("shows no heading and no switch while the server offers neither service", async () => {
    const page = await services([NOT_OFFERED]);
    await page.until(
      () => page.requests.includes(SOUNDIIZ) && page.requests.includes(LISTENING),
      "both reads"
    );
    assert.equal(page.control(), undefined);
    assert.ok(!page.heading());
  });

  it("shows the heading over the Soundiiz switch alone", async () => {
    const alone = await services([OFF]);
    await alone.shown();
    assert.ok(alone.heading());
    assert.ok(!alone.text().includes("Listening history"));
  });

  it("a link to it scrolls there once it shows", async () => {
    const page = await services([OFF]);
    const targets: string[] = [];
    page.dom.window.HTMLElement.prototype.scrollIntoView = function () {
      targets.push(this.id);
    };
    await page.show(false);
    window.history.replaceState(null, "", "#connected-services");
    await page.show(true);
    await page.shown();
    assert.deepEqual(targets, ["connected-services"]);
    assert.ok(!document.getElementById("connected-services")!.hidden);
  });

  it("shows the heading over listening history alone", async () => {
    const page = await services([NOT_OFFERED], [], { body: { state: "not_connected" } });
    await page.until(() => page.text().includes("Listening history"), "the row");
    assert.ok(page.heading());
    assert.equal(page.control(), undefined);
  });

  it("shows no switch when its state cannot be read", async () => {
    const page = await services([FAILED]);
    await page.until(() => page.requests.includes(SOUNDIIZ), "the read");
    assert.equal(page.control(), undefined);
  });

  it("starts off, and links to what Soundiiz gets", async () => {
    const page = await services([OFF], [ON]);
    await page.shown();
    assert.equal(page.state(), "false");
    assert.match(
      page.control()!.textContent!,
      /Off\. Playlists go to Soundiiz when you ask your AI app/
    );
    assert.ok(page.dom.window.document.querySelector('a[href$="/privacy#providers"]'));
    await page.press();
    await page.until(() => page.state() === "true", "the switch on");
    assert.match(page.control()!.textContent!, /On\. Playlists go to Soundiiz/);
    assert.deepEqual(page.posts, [{ on: true }]);
  });

  it("says that it works on a press, sends one change for two, and moves on the answer", async () => {
    const page = await services([OFF], [ON]);
    await page.shown();
    act(() => {
      page.control()!.click();
      page.control()!.click();
    });
    assert.match(page.control()!.textContent!, /Turning on…/);
    assert.equal(page.control()!.getAttribute("aria-busy"), "true");
    assert.equal(page.state(), "false");
    await page.until(() => page.state() === "true", "the switch on");
    assert.doesNotMatch(page.control()!.textContent!, /Turning/);
    assert.equal(page.control()!.getAttribute("aria-busy"), null);
    assert.deepEqual(page.posts, [{ on: true }]);
  });

  it("turns off, and stays while the server still offers it", async () => {
    const page = await services([ON, OFF], [OFF]);
    await page.shown();
    assert.equal(page.state(), "true");
    await page.press();
    await page.until(() => page.state() === "false", "the switch off");
    assert.deepEqual(page.posts, [{ on: false }]);
  });

  it("goes away after an off when this account is no longer offered it", async () => {
    const page = await services([ON, NOT_OFFERED], [OFF]);
    await page.shown();
    await page.press();
    await page.until(() => page.control() === undefined, "no switch");
    assert.ok(!page.heading());
  });

  for (const [from, read] of [
    ["false", OFF],
    ["true", ON],
  ] as const) {
    it(`keeps ${from} and says so when the server refuses the change`, async () => {
      const page = await services([read], [FAILED]);
      await page.shown();
      await page.press();
      await page.until(() => page.text().includes("nothing changed"), "the failure");
      assert.equal(page.state(), from);
      assert.equal(page.posts.length, 1);
    });
  }

  it("shows the change when only its answer was lost", async () => {
    const page = await services([OFF, ON], ["lost"]);
    await page.shown();
    await page.press();
    await page.until(() => page.state() === "true", "the switch on");
    assert.doesNotMatch(page.text(), /nothing changed|could not confirm that change/);
    assert.deepEqual(page.posts, [{ on: true }]);
  });

  it("keeps the last state it knew, and says so, when nothing can be read any more", async () => {
    const page = await services([OFF, "lost"], ["lost"]);
    await page.shown();
    await page.press();
    await page.until(() => page.text().includes("could not confirm that change"), "the failure");
    assert.equal(page.state(), "false");
    assert.equal(page.calls(), 3, "one read, one change, one read");
  });
});
