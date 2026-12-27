/** A finger that went this far has swiped. */
const FAR = 48;
/** So has one that was this quick, in px per ms, however short. */
const QUICK = 0.35;

/** What a finger that lifted meant: 1 for the next one, -1 for the one before, 0 for neither. */
export function swipeEnds(dx: number, ms: number): 1 | -1 | 0 {
  if (Math.abs(dx) < FAR && Math.abs(dx) / Math.max(1, ms) < QUICK) return 0;
  return dx < 0 ? 1 : -1;
}
