import assert from "node:assert/strict";
import { it } from "node:test";
import { goalsOf, nextItem, planFields, planItem, planOf, planWords } from "../plan-view";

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
  assert.deepEqual(stands({ window_end: "2026-13-01" }), ["none", ""]);
  // A plan can keep its deadline in a field of its own.
  assert.deepEqual(stands({ due: "2026-10-05" }), ["late", "7 days late"]);
  assert.deepEqual(stands({ status: "in-review" }), ["now", "in-review"]);
  // The first of the two that passes counts.
  assert.deepEqual(stands({ window_end: "2026-11-01", due: "2026-10-05" })[0], "late");
  assert.deepEqual(stands({ window_end: "2026-10-05", due: "2026-11-01" })[0], "late");
  const start = { window_start: "2026-10-14" };
  assert.deepEqual(stands({ ...start, due: "2026-10-16" }), ["next", "14 Oct, by 16 Oct"]);
  assert.deepEqual(stands({ ...start, due: "2026-10-13" }), ["next", "14 Oct, by tomorrow"]);
  assert.deepEqual(stands({ status: "active", due: "2026-10-16" }), ["now", "by 16 Oct"]);
  // A deadline beside the window never changes the days that the window shows.
  const both = { ...days("2026-10-14", "2026-10-20") };
  assert.deepEqual(stands({ ...both, due: "2026-10-16" }), ["next", "14 Oct to 20 Oct, by 16 Oct"]);
  assert.deepEqual(stands({ ...both, due: "2026-10-13" }), [
    "next",
    "14 Oct to 20 Oct, by tomorrow",
  ]);
  // What was finished and put away is done. Of a status of its own, Home knows only that.
  const away = { lifecycle: "archived", due: "2026-10-05" };
  assert.deepEqual(stands({ ...away, status: "completed" })[0], "done");
  assert.deepEqual(stands({ ...away, status: "handed_over" }), ["away", "Handed over"]);
});

it("an area is nobody's next step, and the sum names what the line leaves out", () => {
  const plan = planOf(
    [
      item("Workshop", { kind: "area", status: undefined }),
      item("Old", { status: "completed", lifecycle: "archived" }),
      item("Given up", { status: "cancelled" }),
    ],
    TODAY
  );
  assert.equal(nextItem(plan), null);
  assert.equal(planWords(plan), "1 done, 1 area, 1 dropped");
  const names = (...rows: Parameters<typeof planFields>[0]) =>
    planFields(rows).map(({ name }) => name);
  assert.ok(names(...plan.done.map(({ row }) => ({ ...row, id: "x" }))).includes("lifecycle"));
  assert.ok(!names(item("New", { lifecycle: "active" })).includes("lifecycle"));
  assert.equal(
    planFields([item("New", { due: TODAY })]).find(({ name }) => name === "due")?.type,
    "date"
  );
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
  // A start is not an end, so work that runs on without one never hides what has to end.
  const running = item("Runs on", { status: "active", window_start: "2026-01-01" });
  const ending = item("Ends", { status: "active", window_end: "2026-10-13" });
  assert.equal(nextItem(planOf([running, ending], TODAY))?.title, "Ends");
  const order = (key: "now" | "done", ...rows: ReturnType<typeof item>[]) =>
    planOf(rows, TODAY)[key].map(({ title }) => title);
  assert.deepEqual(order("now", running, ending), ["Ends", "Runs on"]);
  const done = (title: string, window_end?: string) =>
    item(title, { status: "completed", window_end });
  assert.deepEqual(
    order("done", done("No day"), done("Older", "2026-09-01"), done("Newer", "2026-10-01")),
    ["Newer", "Older", "No day"]
  );
  // Home cannot know whether a status of the memory's own is finished, so it is named last.
  const own = item("Own word", { status: "shipped", window_end: "2026-10-12" });
  assert.equal(
    nextItem(planOf([own, item("An idea", { status: "candidate" })], TODAY))?.title,
    "An idea"
  );
  const late = planOf(
    [
      item("Less late", { window_start: "2026-01-01", due: "2026-10-10" }),
      item("More late", { due: "2026-10-01" }),
    ],
    TODAY
  );
  assert.equal(nextItem(late)?.title, "More late");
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

// One day did four jobs here once: late, the words, the line and the order. Every mix of days, for
// every state, so that no correction of one of them moves another.
it("keeps a window, a deadline and what is late apart, for every mix of days", () => {
  const some = ["2026-10-02", "2026-10-11", TODAY, "2026-10-13", "2026-10-20"];
  const maybe = [undefined, ...some];
  const states = ["planned", "active", "waiting", "blocked", "candidate", "completed", "cancelled"];
  let seen = 0;
  for (const status of states)
    for (const start of maybe)
      for (const end of maybe)
        for (const due of maybe) {
          if (start && end && start > end) continue;
          const values = { status, window_start: start, window_end: end, due };
          const name = JSON.stringify(values);
          const { standing, when, from, to, last } = planItem(item("Kite", values), TODAY);
          const first = [end, due].filter((day) => day !== undefined).sort()[0];
          assert.equal(last, first ?? null, name);
          const open = !["completed", "cancelled"].includes(status);
          assert.equal(standing === "late", open && first !== undefined && first < TODAY, name);
          // The line: a length only between the two days of a window, and a point everywhere else.
          assert.equal(from, start ?? (end ? null : (due ?? null)), name);
          assert.equal(to, end ?? start ?? due ?? null, name);
          // The words: a deadline is only ever "by".
          if (due && !start && !end) assert.doesNotMatch(when, /until|to /, name);
          if (["now", "next"].includes(standing) && due)
            assert.equal(
              /\bby /.test(when),
              due !== end || (standing === "next" && !start),
              name + when
            );
          assert.equal(
            / to /.test(when),
            standing === "next" && Boolean(start && end && start !== end),
            name
          );
          seen += 1;
        }
  assert.ok(seen > 1000);
});
