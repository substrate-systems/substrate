import type { LibraryPages } from "@/lib/exomem-hosted/cloud-library";

type Hit = LibraryPages["hits"][number];

/** Where a page of a list begins. */
export type Step = {
  continuation?: string;
  /** The memory lists 100 pages to one question; the next question asks up to this day. */
  until?: string;
  /** The day of the first page that this question gave. */
  from: string | null;
  /** How many pages stand before this one, or null where that is not known. */
  before: number | null;
};
export const FIRST_STEP: Step = { from: null, before: 0 };

export type Turned = {
  hits: Hit[];
  next: Step | null;
  /** What the list does not hold, when it is known to lack something. */
  lacks: "narrower" | "rest" | { day: string } | null;
};

const dayOf = (hit?: Hit): string | null =>
  /^\d{4}-\d{2}-\d{2}/.exec(hit?.updated ?? "")?.[0] ?? null;
const dayBefore = (day: string): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** What one answer shows, and where the list goes on. */
export function turned(
  step: Step,
  { hits, continuation, cutOff }: LibraryPages,
  { query, total }: { query: string; total: number | null }
): Turned {
  const from = step.from ?? dayOf(hits[0]);
  const after = (shown: Hit[]) => (step.before === null ? null : step.before + shown.length);
  if (continuation)
    return {
      hits,
      next: {
        continuation,
        ...(step.until && { until: step.until }),
        from,
        before: after(hits),
      },
      lacks: null,
    };
  if (!cutOff) {
    const short = total !== null && !query && step.before !== null && after(hits)! < total;
    return { hits, next: null, lacks: short ? "rest" : null };
  }
  if (query) return { hits, next: null, lacks: "narrower" };
  const last = dayOf(hits.at(-1));
  if (!last) return { hits, next: null, lacks: "rest" };
  // One day filled the whole answer: no question by day reaches the rest of it.
  if (from === last)
    return {
      hits,
      next: { until: dayBefore(last), from: null, before: null },
      lacks: { day: last },
    };
  // The next question gives all of the last day, so this page leaves that day to it.
  const whole = hits.filter((hit) => dayOf(hit) !== last);
  return whole.length > 0
    ? { hits: whole, next: { until: last, from: null, before: after(whole) }, lacks: null }
    : { hits, next: { until: last, from: null, before: null }, lacks: null };
}
