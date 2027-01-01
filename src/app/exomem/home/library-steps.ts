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
  /** The pages that the list has shown of its last day, which the next question gives again. */
  shown: { day: string; refs: readonly string[] } | null;
};
export const FIRST_STEP: Step = { from: null, before: 0, shown: null };

export type Turned = {
  hits: Hit[];
  next: Step | null;
  /** What the list does not hold, when it is known to lack something. */
  lacks: "narrower" | "rest" | { day: string } | null;
  /** This answer held only pages that the list has shown, so the next one takes its place. */
  skip: boolean;
};

const dayOf = (hit?: Hit): string | null =>
  /^\d{4}-\d{2}-\d{2}/.exec(hit?.updated ?? "")?.[0] ?? null;
const dayBefore = (day: string): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/**
 * What one answer shows, and where the list goes on. `keep` is for a list that the memory cannot
 * ask for by itself: the answer also holds other pages, which the list leaves out.
 */
export function turned(
  step: Step,
  { hits: given, continuation, cutOff, partial }: LibraryPages,
  {
    query,
    total,
    keep = () => true,
  }: { query: string; total: number | null; keep?: (hit: Hit) => boolean }
): Turned {
  const fresh = given.filter(({ ref }) => !step.shown?.refs.includes(ref));
  const hits = fresh.filter(keep);
  const before = step.before === null ? null : step.before + hits.length;
  const from = step.from ?? dayOf(given[0]);
  const last = dayOf(given.at(-1));
  const shown = last && {
    day: last,
    refs: [
      ...(step.shown?.day === last ? step.shown.refs : []),
      ...fresh.filter((hit) => dayOf(hit) === last).map(({ ref }) => ref),
    ],
  };
  const on = (next: Omit<Step, "before" | "shown">): Turned => ({
    hits,
    next: { ...next, before, shown: shown || null },
    lacks: null,
    // An answer that kept pages back stays, so that the page can say so.
    skip: hits.length === 0 && !partial,
  });
  const end = (lacks: Turned["lacks"]): Turned => ({ hits, next: null, lacks, skip: false });
  if (continuation) return on({ continuation, ...(step.until && { until: step.until }), from });
  if (!cutOff)
    return end(total !== null && !query && before !== null && before < total ? "rest" : null);
  if (query) return end("narrower");
  if (!last) return end("rest");
  // One day filled the whole answer: no question by day reaches the rest of it.
  if (from === last)
    return {
      hits,
      next: { until: dayBefore(last), from: null, before: null, shown: null },
      lacks: { day: last },
      skip: false,
    };
  return on({ until: last, from: null });
}
