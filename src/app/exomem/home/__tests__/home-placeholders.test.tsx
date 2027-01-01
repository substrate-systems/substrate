import assert from "node:assert/strict";
import { before, it, mock } from "node:test";
import { type HomePage } from "../home-frame";
import { CLAUDE, home, NONE } from "./home-fixture";

/** The folder of the page, which is how Home knows what it shows while it loads. */
let folder: string | null = null;
before(() => {
  mock.module("next/navigation", {
    namedExports: {
      usePathname: () => `/exomem/home${folder ? `/${folder}` : ""}`,
      useSelectedLayoutSegment: () => folder,
      useSelectedLayoutSegments: () => (folder ? [folder] : []),
    },
  });
});

/** A read that answers when the test says so, and the call that lets it. */
function held() {
  let answer = () => {};
  const read = new Promise<void>((resolve) => {
    answer = resolve;
  });
  return { read, answer: () => answer() };
}

const grey = () => [...document.querySelectorAll("main [data-grey]")];
const hidden = (part: Element) => part.closest('[aria-hidden="true"]') !== null;

// The first test of this file: the tiles come in once for as long as the page is open.
it("the next step's grey and the tiles go on from the first ones, also over three steps", async () => {
  const state = held();
  const list = held();
  const shown = await home(NONE, undefined, undefined, state.read, {
    page: "overview",
    intercept: (path) =>
      path === "/api/evermatter/apps"
        ? list.read.then(() => Response.json({ apps: [CLAUDE] }))
        : undefined,
  });
  const comesFor = (place: Element, currentTime: number) => {
    place.getAnimations = () => [{ animationName: "comes", currentTime }] as unknown as Animation[];
  };
  const since = (place: Element) => (place as HTMLElement).style.getPropertyValue("--since");
  const tiles = () => document.querySelector("[data-entering]")!;
  await shown.until(() => grey().length > 0, "the loading page");
  comesFor(grey()[0], 250);
  comesFor(tiles().children[0], 260);
  state.answer();
  await shown.until(() => shown.text().includes("Reading your apps…"), "the second step");
  assert.equal(since(grey()[0]), "-250ms");
  assert.equal(since(tiles()), "-260ms");
  comesFor(grey()[0], 100);
  const { comeSoFar } = await import("../home-placeholders");
  assert.equal(comeSoFar("[data-grey]"), 350);
  list.answer();
  await shown.until(() => shown.text().includes("Claude"), "the apps");
});

/** What the page has as grey while Home loads, and what says that it has loaded. */
/** Library's own pages are in e2e/exomem-home/library.spec.ts. */
type OnePart = Exclude<HomePage, "library" | "collections" | "plans">;
const PAGES: Record<OnePart, { panels: number; signs: number; loaded: string }> = {
  overview: { panels: 0, signs: 3, loaded: "Claude" },
  apps: { panels: 1, signs: 3, loaded: "Instructions" },
  settings: { panels: 4, signs: 0, loaded: "Your data" },
};

for (const [page, { panels, signs, loaded }] of Object.entries(PAGES) as [
  OnePart,
  (typeof PAGES)[OnePart],
][])
  it(`${page} keeps the room of its content while Home loads, and says one sentence`, async () => {
    folder = page === "overview" ? null : page;
    const { read, answer } = held();
    const shown = await home(NONE, undefined, undefined, read, {
      page,
      channelOn: true,
      apps: [CLAUDE],
    });
    await shown.until(() => grey().length > 0, "the loading page");
    const within = grey().at(-1)!;
    // The fixture has no class names: panels and signs are counted by their place.
    if (page === "settings") assert.equal(within.children.length, panels);
    if (page === "apps") {
      assert.equal(within.children[0].children.length, signs);
      assert.equal(within.children.length, 1 + panels);
    }
    if (page === "overview") assert.ok(grey().some((part) => part.children.length === signs));
    assert.ok(grey().every(hidden), "a screen reader hears none of it");
    assert.ok(
      grey().every((part) => part.querySelector("a, button, input, [tabindex]") === null),
      "and nothing grey takes the focus"
    );
    assert.equal(shown.text().split("Checking your Evermatter…").length, 2);
    answer();
    await shown.until(() => shown.text().includes(loaded), "the loaded page");
    assert.doesNotMatch(shown.text(), /Checking your Evermatter…/);
    folder = null;
  });

for (const page of ["overview", "apps"] as const)
  for (const fails of [false, true])
    it(`${page} has grey apps until the list ${fails ? "fails" : "arrives"}`, async () => {
      const { read, answer } = held();
      const shown = await home(NONE, undefined, undefined, undefined, {
        page,
        apps: [CLAUDE],
        intercept: (path) =>
          path === "/api/evermatter/apps"
            ? read.then(() =>
                fails ? Response.json({}, { status: 503 }) : Response.json({ apps: [CLAUDE] })
              )
            : undefined,
      });
      await shown.until(() => shown.text().includes("Reading your apps…"), "grey apps");
      assert.ok(grey().some((part) => part.textContent?.trim() === "" && hidden(part)));
      answer();
      const said = fails ? "Your apps can’t be listed right now." : "Claude";
      await shown.until(() => shown.text().includes(said), said);
      assert.equal(grey().length, 0);
      assert.doesNotMatch(shown.text(), /Reading your apps…/);
    });

it("an app's level is grey until it is read, and nothing can be chosen before", async () => {
  const { read, answer } = held();
  const shown = await home(NONE, undefined, undefined, undefined, {
    page: "apps",
    channelOn: true,
    apps: [CLAUDE],
    intercept: (path) =>
      path === "/api/evermatter/cloud/home/levels"
        ? read.then(() => Response.json({}, { status: 404 }))
        : undefined,
  });
  await shown.until(() => shown.text().includes("Reading your levels…"), "the level's room");
  assert.equal(grey().length, 1);
  assert.equal(document.querySelectorAll("fieldset").length, 0);
  answer();
  await shown.until(() => !shown.text().includes("Reading your levels…"), "the answer");
  assert.equal(grey().length, 0);
});

it("the grey of the next step goes on where the first one stands, and an entered one stays", async () => {
  const { comeSoFar, goesOnFrom } = await import("../home-placeholders");
  const { read } = held();
  await home(NONE, undefined, undefined, read, { page: "overview", apps: [CLAUDE] });
  const place = grey()[0];
  const ways = (...now: object[]) => {
    place.getAnimations = () => now as Animation[];
    return comeSoFar("[data-grey]");
  };
  // A hover's transition is listed first, and is none of ours.
  assert.equal(ways({ currentTime: 40 }, { animationName: "comes", currentTime: 120 }), 120);
  assert.equal(ways({ currentTime: 40 }), null);
  assert.equal(comeSoFar("[data-nothing]"), 0);
  assert.deepEqual(goesOnFrom(120), { "--since": "-120ms" });
  assert.equal(goesOnFrom(null), undefined);
});

it("Overview keeps the room of its line until what the memory did is read", async () => {
  const { read, answer } = held();
  const shown = await home(NONE, undefined, undefined, undefined, {
    page: "overview",
    channelOn: true,
    apps: [CLAUDE],
    intercept: (path) =>
      path === "/api/evermatter/cloud/home/live"
        ? read.then(() => Response.json({}, { status: 404 }))
        : undefined,
  });
  await shown.until(() => shown.text().includes("Reading what your memory did last…"), "the room");
  assert.equal(grey().length, 1);
  answer();
  await shown.until(() => !shown.text().includes("Reading what your memory did last…"), "the end");
  assert.equal(grey().length, 0);
});
