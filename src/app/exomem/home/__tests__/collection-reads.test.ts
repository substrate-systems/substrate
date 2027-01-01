import assert from "node:assert/strict";
import { it } from "node:test";
import { type Ask, everyGroup, everyRow, readPage } from "../collection-reads";

const row = (number: number) => ({ id: String(number), page: null, values: { number } });
const many = (from: number, length: number) =>
  Array.from({ length }, (_, number) => row(from + number));
/** Gives the prepared answers in order, and keeps what it was asked. */
function memory(...answers: unknown[]) {
  const asked: Record<string, unknown>[] = [];
  const ask: Ask = async (_operation, body) => {
    asked.push(body);
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { ask, asked };
}

const FILE = { most: 10_000, answers: 400 };

it("reads every row in parts, and says how far it is", async () => {
  const { ask, asked } = memory(
    { rows: many(0, 200), total: 230, continuation: "a" },
    { rows: many(200, 30), total: 230, continuation: null }
  );
  const parts: number[] = [];
  const all = await everyRow(ask, { ...FILE, id: "x" }, (read) => parts.push(read));
  assert.ok("rows" in all);
  assert.equal(all.rows.length, 230);
  assert.deepEqual(parts, [200, 230]);
  assert.deepEqual(asked, [
    { id: "x", limit: 200 },
    { id: "x", limit: 200, continuation: "a" },
  ]);
});

it("stops at the most that it may hold, and keeps the whole number", async () => {
  const { ask, asked } = memory({ rows: many(0, 150), total: 900, continuation: "a" });
  const all = await everyRow(ask, { ...FILE, most: 150 });
  assert.ok("rows" in all);
  assert.deepEqual([all.rows.length, all.total, asked], [150, 900, [{ limit: 150 }]]);
});

// Catches a plan with long texts that holds up all of Home, call after call.
it("ends after so many answers, also inside a row, and when nobody waits any more", async () => {
  const one = (at: number) => ({ rows: many(at, 1), total: 50, continuation: "on" });
  const slow = memory(...[0, 1, 2, 3, 4, 5].map(one));
  const some = await everyRow(slow.ask, { most: 600, answers: 4 });
  assert.ok("rows" in some);
  assert.deepEqual([some.rows.length, some.total, slow.asked.length], [4, 50, 4]);
  const part = (start: number) => ({
    rows: [],
    total: 1,
    continuation: "on",
    part: { start, end: start + 1, total: 90, text: "x" },
  });
  const huge = memory(...Array.from({ length: 9 }, (_, at) => part(at)));
  const none = await everyRow(huge.ask, { most: 600, answers: 4 });
  assert.ok("rows" in none);
  assert.deepEqual([none.rows.length, none.total, huge.asked.length], [0, 1, 4]);
  const left = memory(...[0, 1, 2].map(one));
  const leave = () => {
    throw new Error("left");
  };
  await assert.rejects(everyRow(left.ask, FILE, leave));
  assert.equal(left.asked.length, 1);
});

it("begins again when the collection changed, and never mixes two states", async () => {
  const changed = { refused: "changed" };
  const first = { rows: many(0, 200), total: 201, continuation: "a" };
  const second = { rows: many(500, 2), total: 2, continuation: null };
  const all = await everyRow(memory(first, changed, second).ask, FILE);
  assert.deepEqual(all, { rows: many(500, 2), total: 2, continuation: null });
  assert.deepEqual(await everyRow(memory(first, changed, first, changed).ask, FILE), changed);
  assert.deepEqual(await everyRow(memory({ refused: "absent" }).ask, FILE), { refused: "absent" });
  await assert.rejects(everyRow(memory(first, new Error("away")).ask, FILE));
});

it("fills a page from as many answers as it takes, and says where it ended", async () => {
  const { ask, asked } = memory(
    { rows: many(0, 18), total: 60, continuation: "a" },
    { rows: many(18, 7), total: 60, continuation: "b" }
  );
  const page = await readPage(ask, { id: "x", limit: 25, continuation: "start" });
  assert.deepEqual(page, { rows: many(0, 25), total: 60, continuation: "b" });
  assert.deepEqual(asked, [
    { id: "x", limit: 25, continuation: "start" },
    { id: "x", limit: 7, continuation: "a" },
  ]);
  // Large rows make a shorter page, and not an endless wait.
  const slow = memory(
    ...Array.from({ length: 9 }, (_, at) => ({ rows: many(at, 1), total: 60, continuation: "on" }))
  );
  const short = await readPage(slow.ask, { limit: 25 });
  assert.ok("rows" in short);
  assert.deepEqual([short.rows.length, short.continuation, slow.asked.length], [6, "on", 6]);
});

it("joins a row that is too large for one answer, and goes on after it", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const note = "õ🪁".repeat(40);
  // The server counts characters, and JavaScript counts this kite as two.
  const text = [...JSON.stringify({ row: { record_id: id, id: "lantern.a1b2", note } })];
  const part = (start: number, end: number, continuation: string) => ({
    rows: [],
    total: 2,
    continuation,
    part: {
      start,
      end: Math.min(end, text.length),
      total: text.length,
      text: text.slice(start, end).join(""),
    },
  });
  const whole = memory(part(0, 30, "a"), part(30, 999, "b"), {
    rows: many(1, 1),
    total: 2,
    continuation: null,
  });
  const page = await readPage(whole.ask, { limit: 25 });
  assert.ok("rows" in page);
  assert.equal(page.rows.length, 2);
  assert.equal(page.rows[0].id, id);
  assert.equal(page.rows[0].page, "lantern.a1b2");
  assert.deepEqual(page.rows[0].values, { note });
  await assert.rejects(readPage(memory(part(0, 30, "a"), part(31, 999, "b")).ask, { limit: 25 }));
  // It can come late in a long reading.
  const late = memory(
    ...Array.from({ length: 120 }, (_, at) => ({
      rows: many(at, 1),
      total: 121,
      continuation: "on",
    })),
    part(0, 30, "a"),
    { ...part(30, 999, "b"), continuation: null }
  );
  const all = await everyRow(late.ask, FILE);
  assert.ok("rows" in all);
  assert.equal(all.rows.length, 121);
});

it("gathers the groups, and says when the memory has more than it gives", async () => {
  const group = (value: string | null, rows = 1, measured: number | null = rows) => ({
    value,
    rows,
    measured,
  });
  const part = (value: string, continuation: string | null) => ({
    groups: [group(value)],
    continuation,
    cut: false,
    undated: 0,
  });
  const measure = { op: "count" };
  assert.deepEqual(await everyGroup(memory(part("a", "1"), part("b", null)).ask, { measure }), {
    groups: [group("a"), group("b")],
    continuation: null,
    cut: false,
    undated: 0,
  });
  const endless = memory(...Array.from({ length: 9 }, () => part("a", "on")));
  const cut = await everyGroup(endless.ask, { measure });
  assert.equal("cut" in cut && cut.cut, true);
  assert.equal(endless.asked.length, 5);
  // A missing value and an empty one are the same to a person.
  const empty = {
    ...part("a", null),
    groups: [group("b", 1, 10), group(null, 3, 9), group("", 2, 4)],
  };
  for (const [op, measured] of [
    ["sum", 13],
    ["max", 9],
    ["avg", null],
  ] as const) {
    const answer = await everyGroup(memory(empty).ask, { measure: { op } });
    assert.ok("groups" in answer);
    const [joined, other] = [group(null, 5, measured), group("b", 1, 10)];
    // The largest stays first, and one without a number stands last.
    assert.deepEqual(answer.groups, op === "sum" ? [joined, other] : [other, joined]);
  }
});

it("asks for the longer time only after the short one was not enough", async () => {
  const tooLong = { refused: "too_long" };
  const busy = { refused: "busy" };
  const whole = { groups: [], continuation: null, cut: false, undated: 0 };
  const slow = memory(tooLong, busy, whole);
  assert.deepEqual(await everyGroup(slow.ask, { measure: { op: "count" } }, [0, 0]), whole);
  assert.deepEqual(
    slow.asked.map(({ long }) => long),
    [undefined, true, true]
  );
  assert.deepEqual(await everyGroup(memory(tooLong, tooLong).ask, {}, [0]), tooLong);
  assert.deepEqual(await everyGroup(memory(tooLong, busy, busy).ask, {}, [0]), busy);
  // The plain count has no longer form.
  const plain = memory(tooLong);
  assert.deepEqual(await everyGroup(plain.ask, { plain: true }, [0]), tooLong);
  assert.equal(plain.asked.length, 1);
  // The small chart of a card does not ask for it, and the memory hears nothing of its size.
  const small = memory(tooLong);
  assert.deepEqual(await everyGroup(small.ask, { id: "a", small: true }, [0]), tooLong);
  assert.deepEqual(small.asked, [{ id: "a" }]);
});
