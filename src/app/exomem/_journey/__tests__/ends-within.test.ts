import assert from "node:assert/strict";
import { afterEach, beforeEach, it, mock } from "node:test";
import { endsWithin } from "../ends-within";

beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
afterEach(() => mock.timers.reset());

it("ends a request that has had no answer for its whole time", () => {
  const { signal } = endsWithin(15_000, new AbortController().signal);
  mock.timers.tick(14_999);
  assert.equal(signal.aborted, false);
  mock.timers.tick(1);
  assert.equal(signal.aborted, true);
});

it("ends a request with what it belongs to, also when that has ended already", () => {
  const page = new AbortController();
  const { signal } = endsWithin(15_000, page.signal);
  page.abort();
  assert.equal(signal.aborted, true);
  assert.equal(endsWithin(15_000, page.signal).signal.aborted, true);
});

it("leaves an answered request alone", () => {
  const page = new AbortController();
  const { signal, done } = endsWithin(15_000, page.signal);
  done();
  mock.timers.tick(15_000);
  page.abort();
  assert.equal(signal.aborted, false);
});
