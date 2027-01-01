import assert from "node:assert/strict";
import { it } from "node:test";
import { goalsOf, nextItem, planItem, planOf, planWords } from "../plan-view";

const TODAY = "2026-10-12";
const item = (title: string, values: Record<string, unknown> = {}) => ({
  id: title,
  page: null,
  values: { title, status: "planned", ...values },
});
const stands = (values: Record<string, unknown>) => {
  const { standing, when } = planItem(item("Kite", values), TODAY);
  return [standing, when];
};

it("an item stands where its state and its days put it", () => {
  const days = (window_start?: string, window_end?: string) => ({ window_start, window_end });
  assert.deepEqual(stands({ status: "completed", ...days(undefined, "2026-10-11") }), [
    "done",
    "yesterday",
  ]);
  assert.deepEqual(stands({ status: "active", ...days(undefined, "2026-10-09") }), [
    "late",
    "3 days late",
  ]);
  assert.deepEqual(stands({ status: "cancelled", ...days(undefined, "2026-10-09") })[0], "dropped");
  assert.deepEqual(stands({ status: "blocked", ...days(undefined, "2026-10-20") }), [
    "wait",
    "by 20 Oct",
  ]);
  assert.deepEqual(stands(days("2026-10-01", "2026-10-12")), ["now", "today"]);
  assert.deepEqual(stands(days("2026-10-14", "2026-10-20")), ["next", "14 Oct to 20 Oct"]);
  assert.deepEqual(stands(days(undefined, "2026-10-13")), ["next", "by tomorrow"]);
  assert.deepEqual(stands({}), ["none", ""]);
  assert.deepEqual(stands({ status: "candidate" }), ["idea", ""]);
  assert.deepEqual(stands({ window_end: "some day" }), ["none", ""]);
});

it("a plan is read by date, then by weight, and names the one thing that comes next", () => {
  const plan = planOf(
    [
      item("Idea", { status: "candidate" }),
      item("Small", { priority: "low" }),
      item("Big", { priority: "high" }),
      item("Later", { window_start: "2026-12-01" }),
      item("Sooner", { window_start: "2026-11-01" }),
      item("Running", { status: "active" }),
    ],
    TODAY
  );
  assert.deepEqual(
    plan.none.map(({ title }) => title),
    ["Big", "Small"]
  );
  assert.deepEqual(
    plan.next.map(({ title }) => title),
    ["Sooner", "Later"]
  );
  assert.equal(nextItem(plan)?.title, "Sooner");
  assert.equal(planWords(plan), "1 under way, 4 to come, 1 idea");
  assert.equal(nextItem(planOf([], TODAY)), null);
});

it("items stand once under the goal that they serve, also when they close a circle", () => {
  const items = [
    item("Festival"),
    item("Lanterns", { parent: "Festival", status: "completed" }),
    item("Kites", { parent: "[[Festival]]" }),
    item("String", { parent: "Kites" }),
    item("Paint"),
    item("Egg", { parent: "Hen" }),
    item("Hen", { parent: "Egg" }),
    item("Lost", { parent: "Nobody" }),
  ].map((row) => planItem(row, TODAY));
  const { goals, alone } = goalsOf(items);
  assert.deepEqual(
    goals.map(({ item: goal, done, parts }) => [goal.title, done, parts.length]),
    [
      ["Festival", 1, 2],
      ["Egg", 0, 1],
    ]
  );
  assert.deepEqual(
    alone.map(({ title }) => title),
    ["Paint", "Lost"]
  );
});
