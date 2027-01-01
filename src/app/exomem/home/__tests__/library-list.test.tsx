import assert from "node:assert/strict";
import { after, before, beforeEach, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import type { LibraryPages } from "@/lib/exomem-hosted/cloud-library";
// It stands in for the stylesheets and for the links.
import "./home-fixture";

type Body = { view: unknown; continuation?: string; until?: string };

// A list of one kind reads entities of every kind, a hundred at a time. Here only three of them
// are people, so most answers hold none.
const SAVED = 6_000;
const dayOf = (number: number) =>
  new Date(Date.UTC(2026, 9, 28) - Math.floor(number / 7) * 86_400_000).toISOString().slice(0, 10);
let people: number[] = [];
function answer({ until }: Body): LibraryPages {
  const from = until
    ? Array.from({ length: SAVED }, (_, number) => number).find((n) => dayOf(n) <= until)!
    : 0;
  const numbers = Array.from({ length: Math.min(100, SAVED - from) }, (_, place) => from + place);
  return {
    hits: numbers.map((number) => ({
      ref: `evermatter://memory/00000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
      title: `Entity ${number}`,
      type: "entity",
      updated: dayOf(number),
      media: null,
      folder: people.includes(number) ? "People" : "Places",
      excerpt: null,
    })),
    continuation: null,
    partial: false,
    cutOff: from + numbers.length < SAVED,
  };
}

let reads = 0;
let root: Root;
let library: import("../library-store").LibraryStore;
const clock = { now: Date.UTC(2026, 9, 28, 12), timeZone: "UTC" };
before(() => {
  const { window } = new JSDOM("<!doctype html><div id=root></div>", { url: "https://home.test/" });
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  Object.assign(globalThis, globals);
  window.HTMLElement.prototype.scrollIntoView = () => {};
  mock.module("@/lib/exomem-hosted/hosted-browser", {
    namedExports: {
      HostedBrowserError: class extends Error {},
      postPrivateJson: async (_path: string, body: Body) => {
        reads += 1;
        return { tenantId: "tenant", state: "live", value: answer(body) };
      },
    },
  });
  mock.module("../home-provider", {
    namedExports: { useHome: () => ({ library, clock, goToSignIn: async () => {} }) },
  });
});
after(() => mock.reset());

const shown = () => [...document.querySelectorAll("li b")].map((name) => name.textContent);
const button = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
async function settled(until: () => boolean) {
  for (let turns = 0; turns < 400 && !until(); turns += 1)
    await act(async () => void (await new Promise((done) => setTimeout(done, 0))));
  assert.ok(until(), "the list comes to rest");
}

async function open() {
  const { createRoot } = await import("react-dom/client");
  const { PageList } = await import("../library-parts");
  root = createRoot(document.getElementById("root")!);
  await act(async () =>
    root.render(
      createElement(PageList, {
        view: { of: "entities", kind: "person" },
        look: "cards",
        folders: new Map([["People", "person"]]),
        total: 3,
        keep: ({ folder }) => folder === "People",
        what: "People",
      })
    )
  );
}
beforeEach(async () => {
  const { LibraryStore } = await import("../library-store");
  library = new LibraryStore();
  reads = 0;
});

// React draws a page again at most 25 times at once, so a list must not go on by a change of state
// for each answer: it took all of Home down when the answers were here already.
it("passes any number of answers without one of its own, also when they are here already", async () => {
  people = [5_700, 5_900, 5_999];
  for (const first of [true, false]) {
    await open();
    await settled(() => shown().length > 0);
    assert.equal(shown()[0], "Entity 5700");
    assert.equal(document.querySelector("[aria-current=page]")?.textContent, "1");
    assert.equal(button("Previous page")?.disabled ?? true, true);
    const sent = reads;
    await act(async () => button("Next page")?.click());
    await settled(() => shown().length > 0 && !shown().includes("Entity 5700"));
    await act(async () => button("Previous page")!.click());
    assert.equal(shown()[0], "Entity 5700");
    if (!first) assert.equal(reads, sent, "what was read is not read again");
    await act(async () => root.unmount());
  }
});

it("ends when it has shown as many as the memory counts, without reading the rest", async () => {
  people = [1, 2, 3];
  await open();
  await settled(() => shown().length > 0);
  assert.deepEqual(shown(), ["Entity 1", "Entity 2", "Entity 3"]);
  assert.equal(button("Next page"), null);
  assert.equal(reads, 1);
  await act(async () => root.unmount());
});
