/*
 * Where the four levels stand on their line. On a wide window each stands at the start of its
 * quarter; on a phone they run from edge to edge.
 */

/** The width of the mark that is dragged. */
export const MARK = 22;
export const LAST_LEVEL = 3;

/** How far apart two levels are on a line of this width. */
export const levelStep = (width: number, edgeToEdge: boolean) =>
  edgeToEdge ? (width - MARK) / LAST_LEVEL : width / (LAST_LEVEL + 1);

/** The place of a finger on the line, 0 to 3; `grip` is where on the mark the finger holds it. */
export function levelAt(x: number, step: number, grip = MARK / 2) {
  return Math.max(0, Math.min(LAST_LEVEL, (x - grip) / step));
}

/**
 * Where on the mark the finger went down. A finger beside the mark takes it by its middle, so the
 * mark comes to the finger; one on the mark keeps its distance, so the mark does not jump.
 */
export function gripOn(x: number, step: number, value: number) {
  const off = (x - MARK / 2) / step - value;
  return Math.abs(off) < 0.35 ? off * step + MARK / 2 : MARK / 2;
}
