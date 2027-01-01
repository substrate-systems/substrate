import assert from "node:assert/strict";
import { it } from "node:test";
import type { LibraryPages } from "@/lib/exomem-hosted/cloud-library";
import { FIRST_STEP, pageFrom, type Step, type Turned, turned } from "../library-steps";

/** A memory server that answers 25 at a time and ranks 100 pages to one question. */
function server(days: string[]) {
  const saved = days.map((updated, number) => ({ ref: `page-${number}`, updated }));
  return ({ continuation, until }: Partial<Step>): LibraryPages => {
    const ranked = saved.filter(({ updated }) => !until || updated <= until).slice(0, 100);
    const all = saved.filter(({ updated }) => !until || updated <= until).length;
    const from = Number(continuation ?? 0);
    const to = from + 25;
    return {
      hits: ranked.slice(from, to).map((hit) => ({
        ...hit,
        title: null,
        type: null,
        media: null,
        folder: null,
        excerpt: null,
      })),
      continuation: to < ranked.length ? String(to) : null,
      partial: false,
      cutOff: to >= ranked.length && all > ranked.length,
    };
  };
}

function readAll(days: string[], total: number | null = days.length) {
  const answer = server(days);
  const seen: string[] = [];
  const lacks: unknown[] = [];
  let step: Step | null = FIRST_STEP;
  for (let turns = 0; step; turns += 1) {
    assert.ok(turns < 60, "the list comes to an end");
    const page: Turned = turned(step, answer(step), { query: "", total });
    assert.equal(page.skip, page.hits.length === 0 && page.next !== null);
    if (step.before !== null) assert.equal(step.before, seen.length);
    seen.push(...page.hits.map(({ ref }) => ref));
    if (page.lacks) lacks.push(page.lacks);
    step = page.next;
  }
  return { seen, lacks };
}
const day = (back: number) => new Date(Date.UTC(2026, 9, 28 - back)).toISOString().slice(0, 10);
const numbered = (length: number) => Array.from({ length }, (_, number) => `page-${number}`);

it("a list goes past the 100 pages of one question, with each page once", () => {
  for (const [length, perDay] of [
    [25, 1],
    [100, 3],
    [101, 1],
    [430, 7],
    [260, 30],
  ]) {
    const days = numbered(length).map((_, number) => day(Math.floor(number / perDay)));
    const { seen, lacks } = readAll(days);
    assert.deepEqual(seen, numbered(length), `${length} pages, ${perDay} each day`);
    assert.deepEqual(lacks, []);
  }
});

it("a list of one kind keeps its own pages, and goes on until it has them all", () => {
  const days = numbered(430).map((_, number) => day(Math.floor(number / 7)));
  const answer = server(days);
  const mine = ({ ref }: { ref: string }) => Number(ref.slice(5)) % 50 === 49;
  const seen: string[] = [];
  let step: Step | null = FIRST_STEP;
  for (let turns = 0; step; turns += 1) {
    assert.ok(turns < 60, "the list comes to an end");
    const page: Turned = turned(step, answer(step), { query: "", total: 8, keep: mine });
    assert.equal(page.skip, page.hits.length === 0 && page.next !== null);
    assert.equal(page.lacks, null);
    seen.push(...page.hits.map(({ ref }) => ref));
    step = page.next;
  }
  assert.deepEqual(
    seen,
    numbered(430).filter((ref) => mine({ ref }))
  );
});

it("a day that began before the end of an answer is not shown twice", () => {
  const spread = (length: number, from: number) => numbered(length).map((_, n) => day(from + n));
  const days = [...spread(60, 0), ...Array(60).fill(day(60)), ...spread(50, 61)];
  assert.deepEqual(readAll(days), { seen: numbered(170), lacks: [] });
  const full = [day(0), ...Array(99).fill(day(1)), ...spread(30, 2)];
  assert.deepEqual(readAll(full), { seen: numbered(130), lacks: [] });
});

it("says so when one day holds more than a question can list, and goes on behind it", () => {
  const days = [...Array(150).fill(day(0)), ...Array(20).fill(day(1))];
  const { seen, lacks } = readAll(days);
  assert.deepEqual(lacks, [{ day: day(0) }]);
  assert.deepEqual(new Set(seen).size, 120);
  assert.equal(seen.at(-1), "page-169");
});

it("a list that ends before the memory's own count says that there is more", () => {
  const days = numbered(10).map((_, number) => day(number));
  assert.deepEqual(readAll(days, 12).lacks, ["rest"]);
  assert.deepEqual(readAll(days, null).lacks, []);
  const undated = { ...server(days)({}), cutOff: true };
  undated.hits = undated.hits.map((hit) => ({ ...hit, updated: null }));
  assert.equal(turned(FIRST_STEP, undated, { query: "", total: null }).lacks, "rest");
});

it("a search that ends early asks for a narrower phrase, and never goes on by day", () => {
  const found = { ...server(numbered(30).map(() => day(0)))({}), continuation: null, cutOff: true };
  assert.deepEqual(turned(FIRST_STEP, found, { query: "kite", total: 400 }), {
    hits: found.hits,
    next: null,
    lacks: "narrower",
    skip: false,
  });
});

it("comes to an end when the memory leads back to an answer that the list has passed", () => {
  const given = server(numbered(30).map((_, number) => day(number)))({});
  for (const lead of [
    () => ({ continuation: "same" }),
    ({ continuation }: Step) => ({ continuation: continuation === "a" ? "b" : "a" }),
  ]) {
    const { page } = pageFrom(FIRST_STEP, (step) => ({ ...given, ...lead(step) }), {
      query: "",
      total: null,
      keep: () => false,
    });
    assert.deepEqual(page, { hits: [], next: null, lacks: "rest", skip: false });
  }
});
