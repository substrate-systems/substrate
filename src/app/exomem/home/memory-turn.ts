/**
 * The memory answers all of a person's Home through four places. Every part of Home that reads it
 * shares two: a large memory answers several reads at once more slowly than one after the other, and
 * a change a person makes meanwhile finds a place free.
 */
const AT_ONCE = 2;
/** Reads that never end would hold every place. The server itself stops sooner. */
const DEADLINE_MS = 15_000;

let running = 0;
const waiting: (() => void)[] = [];

/** Sends a read of the memory as soon as a place is free, in the order in which they were asked. */
export async function inMemoryTurn<T>(send: (deadline: AbortSignal) => Promise<T>): Promise<T> {
  if (running < AT_ONCE) running += 1;
  // The read that ends hands over its place, so nothing that comes later can take it first.
  else await new Promise<void>((go) => waiting.push(go));
  try {
    return await send(AbortSignal.timeout(DEADLINE_MS));
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}
