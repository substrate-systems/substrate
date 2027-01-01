/**
 * Turns to look up who calls. Requests arrive without a known customer, so nothing can share these
 * lookups out by customer. They start in order of arrival, `limit` at once, and the others wait.
 */
export function createLookupTurns(limit: number) {
  let running = 0;
  const line = new Set<() => void>();

  const turn = (): (() => void) => {
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      running -= 1;
      const [next] = line;
      next?.();
    };
  };

  return {
    /** Waits for a turn and returns the function that ends it, or null when `signal` aborts or the time is over. */
    async take(signal: AbortSignal, maxWaitMs: number): Promise<(() => void) | null> {
      if (signal.aborted) return null;
      if (running < limit) {
        running += 1;
        return turn();
      }
      const started = await new Promise<boolean>((resolve) => {
        const leave = (answer: boolean) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", giveUp);
          line.delete(start);
          resolve(answer);
        };
        const giveUp = () => leave(false);
        const start = () => {
          running += 1;
          leave(true);
        };
        const timer = setTimeout(giveUp, maxWaitMs);
        signal.addEventListener("abort", giveUp, { once: true });
        line.add(start);
      });
      if (!started) return null;
      const end = turn();
      // The caller can leave in the same step in which its turn starts.
      if (!signal.aborted) return end;
      end();
      return null;
    },
  };
}
