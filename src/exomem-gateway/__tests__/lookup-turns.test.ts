import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createLookupTurns } from "../lookup-turns";

describe("turns to look up who calls", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  const staying = new AbortController().signal;

  it("starts waiting requests in order of arrival, and ends a turn once", async () => {
    const turns = createLookupTurns(1);
    const endFirst = (await turns.take(staying, 3_000))!;
    const started: number[] = [];
    const waiting = [1, 2].map(async (number) => {
      const end = await turns.take(staying, 3_000);
      started.push(number);
      return end!;
    });
    endFirst();
    endFirst();
    const endSecond = await waiting[0];
    assert.deepEqual(started, [1]);
    endSecond();
    await waiting[1];
    assert.deepEqual(started, [1, 2]);
  });

  it("gives up when the time is over, and keeps the turn for the next request", async () => {
    const turns = createLookupTurns(1);
    const end = (await turns.take(staying, 3_000))!;
    const late = turns.take(staying, 3_000);
    mock.timers.tick(2_000);
    const next = turns.take(staying, 3_000);
    mock.timers.tick(1_000);
    assert.equal(await late, null);
    end();
    assert.ok(await next);
  });

  it("gives the turn on when its caller leaves, also in the step in which the turn starts", async () => {
    const turns = createLookupTurns(1);
    const end = (await turns.take(staying, 3_000))!;
    const [waits, starts] = [new AbortController(), new AbortController()];
    const calls = [turns.take(waits.signal, 3_000), turns.take(starts.signal, 3_000)];
    const next = turns.take(staying, 3_000);
    waits.abort();
    end();
    starts.abort();
    assert.deepEqual(await Promise.all(calls), [null, null]);
    assert.ok(await next);
    assert.equal(await turns.take(AbortSignal.abort(), 3_000), null);
  });
});
