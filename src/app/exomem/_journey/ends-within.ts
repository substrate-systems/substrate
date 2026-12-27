/**
 * The signal of one request, which ends after `ms` or with `ending`; `done` lets go of both.
 *
 * `AbortSignal.any` is the shorter way, but Safari 16.4, Chrome 111 and Firefox 111 lack it. The
 * site is still built for them, and a call that throws there stops the request before it leaves.
 */
export function endsWithin(ms: number, ending: AbortSignal) {
  const request = new AbortController();
  const end = () => request.abort();
  const timer = setTimeout(end, ms);
  ending.addEventListener("abort", end);
  if (ending.aborted) end();
  return {
    signal: request.signal,
    done() {
      clearTimeout(timer);
      ending.removeEventListener("abort", end);
    },
  };
}
