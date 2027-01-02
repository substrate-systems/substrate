import assert from "node:assert/strict";
import { afterEach, beforeEach, it, mock } from "node:test";
import { readActivity } from "../home-api";
import { LibraryStore } from "../library-store";

type Sent = { operation: string; body: Record<string, unknown>; answer: (r: Response) => void };
let sent: Sent[] = [];
beforeEach(() => {
  sent = [];
  Object.assign(globalThis, { document: { cookie: "" } });
  mock.method(globalThis, "fetch", (path: string, options: { body?: string }) => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    sent.push({
      operation: path.split("/").at(-1)!,
      body: options.body ? JSON.parse(options.body) : {},
      answer: resolve,
    });
    return promise;
  });
});
afterEach(async () => {
  // All of Home shares the places, so a read without its answer would keep one from the next test.
  for (let index = 0; index < sent.length; index += 1) {
    sent[index].answer(Response.json({}));
    await settled();
  }
  mock.restoreAll();
  Reflect.deleteProperty(globalThis, "document");
});

const live = (value: unknown, tenantId = "tenant-a") =>
  Response.json({ state: "live", tenantId, value });
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
const keyOf = (ref: string) => `page ${JSON.stringify({ ref })}`;

it("sends two reads at once, and none that nobody waits for any more", async () => {
  const store = new LibraryStore();
  const leave = ["a", "b", "c", "d", "e"].map((ref) => {
    const left = store.watch(keyOf(ref));
    store.load("page", { ref });
    return left;
  });
  assert.equal(sent.length, 2);
  leave[2]();
  sent[0].answer(live("first"));
  await settled();
  assert.deepEqual(
    sent.map(({ body }) => body.ref),
    ["a", "b", "d"]
  );
  // The later read names the account of the first answer, so that a change of account shows.
  assert.equal(sent[2].body.tenantId, "tenant-a");
  // The read that was dropped can be asked for again.
  store.watch(keyOf("c"));
  store.load("page", { ref: "c" });
  sent[1].answer(live("second"));
  sent[2].answer(live("third"));
  await settled();
  assert.equal(sent.at(-1)!.body.ref, "c");
});

it("sends nothing that waited behind other parts of Home when the session ends", async () => {
  const other = new LibraryStore();
  for (const ref of ["x", "y"]) other.ask("page", { ref }).catch(() => {});
  const store = new LibraryStore();
  store.watch(keyOf("a"));
  store.load("page", { ref: "a" });
  store.close();
  sent[0].answer(new Response(null, { status: 503 }));
  await settled();
  assert.deepEqual(
    sent.map(({ body }) => body.ref),
    ["x", "y"]
  );
});

// Catches each part of Home keeping its own count: together they asked for more than the memory has
// places for, and the last ones were refused.
it("shares the two places with the other parts of Home that read the memory", async () => {
  const store = new LibraryStore();
  store.watch(keyOf("a"));
  store.load("page", { ref: "a" });
  void readActivity();
  void readActivity();
  store.watch(keyOf("c"));
  store.load("page", { ref: "c" });
  const names = () => sent.map(({ operation, body }) => body.ref ?? operation);
  assert.deepEqual(names(), ["a", "live"]);
  sent[1].answer(new Response(null, { status: 503 }));
  await settled();
  assert.deepEqual(names(), ["a", "live", "c"], "the page's own read goes first");
  sent[0].answer(live("first"));
  await settled();
  assert.deepEqual(names(), ["a", "live", "c", "live"]);
});

// Catches the news and the live view going on while the page waits for its first part.
it("reads the page's parts before what stands behind it", async () => {
  for (let index = 0; index < 3; index += 1) void readActivity();
  assert.equal(sent.length, 2);
  const store = new LibraryStore();
  for (const ref of ["a", "b", "c"]) store.ask("page", { ref }).catch(() => {});
  const names = () => sent.map(({ operation, body }) => body.ref ?? operation);
  assert.deepEqual(names(), ["live", "live"]);
  for (const place of [0, 1]) sent[place].answer(live("read"));
  await settled();
  assert.deepEqual(names(), ["live", "live", "a", "b"]);
  sent[2].answer(live("read"));
  await settled();
  sent[3].answer(live("read"));
  await settled();
  assert.deepEqual(names(), ["live", "live", "a", "b", "c", "live"]);
});

// Catches a download of many parts that keeps its place until the last one.
it("gives other parts of Home their turn between two questions of one read", async () => {
  const store = new LibraryStore();
  const first = store
    .ask("collections/rows", { part: 1 })
    .then(() => store.ask("collections/rows", { part: 2 }));
  for (const ref of ["a", "b"]) store.ask("page", { ref }).catch(() => {});
  const names = () => sent.map(({ body }) => body.part ?? body.ref);
  assert.deepEqual(names(), [1, "a"]);
  sent[0].answer(live("the first part"));
  await settled();
  assert.deepEqual(names(), [1, "a", "b"]);
  sent[1].answer(live("a page"));
  await settled();
  assert.deepEqual(names(), [1, "a", "b", 2]);
  sent[3].answer(live("the second part"));
  assert.equal(await first, "the second part");
});

// Catches an old phrase that kept both places while the memory answered it part by part.
it("stops a read of several answers once nobody waits for it, and begins it anew later", async () => {
  const store = new LibraryStore();
  const body = { id: "kites", limit: 50 };
  const key = `collections/page ${JSON.stringify(body)}`;
  const part = (continuation: string | null) =>
    live({ rows: [{ id: "a", values: {} }], part: null, total: 2, continuation });
  const leave = store.watch(key);
  store.load("collections/page", body);
  assert.equal(sent.length, 1);
  leave();
  sent[0].answer(part("more"));
  await settled();
  assert.equal(sent.length, 1, "the second part is not asked for");
  assert.equal(store.get(key), undefined);

  store.watch(key);
  store.load("collections/page", body);
  assert.equal(sent.length, 2);
  sent[1].answer(part(null));
  await settled();
  assert.equal(store.get(key)?.state, "live");
});

it("keeps what it read, reads it once, and keeps it when a later read fails", async () => {
  const store = new LibraryStore();
  store.watch(keyOf("a"));
  store.load("page", { ref: "a" });
  store.load("page", { ref: "a" });
  sent[0].answer(live("text"));
  await settled();
  store.load("page", { ref: "a" });
  assert.equal(sent.length, 1);
  store.load("page", { ref: "a" }, true);
  const held = () => store.get(keyOf("a")) as { state: string; value?: string };
  assert.equal(held().value, "text");
  sent[1].answer(Response.json({ state: "unavailable" }, { status: 503 }));
  await settled();
  assert.equal(held().value, "text");
});

it("says that a read failed, and drops everything when the session ends", async () => {
  const store = new LibraryStore();
  for (const ref of ["a", "b", "c", "d"]) {
    store.watch(keyOf(ref));
    store.load("page", { ref });
  }
  sent[0].answer(live("text"));
  sent[1].answer(Response.json({ state: "unavailable" }, { status: 503 }));
  await settled();
  assert.equal(store.get(keyOf("b"))!.state, "failed");
  sent[2].answer(Response.json({ error: "VIEWER_ACCOUNT_CHANGED" }, { status: 403 }));
  await settled();
  assert.equal(store.lost, true);
  assert.equal(store.get(keyOf("a")), undefined);
  sent[3].answer(live("late"));
  await settled();
  assert.equal(store.get(keyOf("d")), undefined);
  store.load("page", { ref: "e" });
  assert.equal(sent.length, 4);
});

it("what it is told to forget is read again when it is shown again", async () => {
  const store = new LibraryStore();
  const leave = store.watch(keyOf("a"));
  store.load("page", { ref: "a" });
  sent[0].answer(live("old"));
  await settled();
  leave();
  store.forget("page", { ref: "a" });
  store.watch(keyOf("a"));
  store.load("page", { ref: "a" });
  assert.equal(sent.length, 2);
});

it("closing it, as a sign-out does, forgets what was read and sends nothing more", async () => {
  const store = new LibraryStore();
  store.watch(keyOf("a"));
  store.load("page", { ref: "a" });
  sent[0].answer(live("a saved text"));
  await settled();
  store.close();
  assert.equal(store.get(keyOf("a")), undefined);
  store.load("page", { ref: "a" });
  assert.equal(sent.length, 1);
});

it("answers of two accounts never stand together", async () => {
  const store = new LibraryStore();
  for (const ref of ["a", "b"]) {
    store.watch(keyOf(ref));
    store.load("page", { ref });
  }
  sent[0].answer(live("mine", "tenant-a"));
  await settled();
  sent[1].answer(live("another's", "tenant-b"));
  await settled();
  assert.equal(store.lost, true);
  assert.equal(store.get(keyOf("a")), undefined);
  assert.equal(store.get(keyOf("b")), undefined);
});

it("keeps the reader's place in a list until the session ends", () => {
  const store = new LibraryStore();
  store.keepPlace("1", "asked", "old mill");
  assert.equal(store.placeAt("1", "asked"), "old mill");
  assert.equal(store.placeAt("2", "asked"), undefined);
  assert.equal(store.placeAt(null, "asked"), undefined);
  store.close();
  assert.equal(store.placeAt("1", "asked"), undefined);
});
