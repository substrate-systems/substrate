/** Where the web stops: a page of Home is rarely this high (px). */
export const HOME_WEB_HEIGHT = 1700;
/** How far the web goes on past both sides of the window, so that no link ends at the edge (px). */
export const HOME_WEB_PAST = 40;

// The approved Home's measures: one note for so much room, how far apart two notes stay, and the
// longest link. Together they make the web light enough to read over.
const ROOM = 8600;
const APART = 48;
const REACH = 98;
/** A note links to so many of the notes that were laid out after it. */
const LINKS = 2;

export type HomeWebLayout = {
  notes: [x: number, y: number, r: number][];
  links: [number, number][];
};

/** The design's generator: the same web on every load. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

const round = (value: number) => Number(value.toFixed(1));

/**
 * The web behind Home, for a window of this width. It is the approved Home's drawing, with its
 * seed, so one width always has the same web. Its links are invented: nothing here is read from a
 * memory.
 */
export function homeWebLayout(width: number): HomeWebLayout {
  const random = seeded(11);
  const span = width + 2 * HOME_WEB_PAST;
  const count = Math.round((span * HOME_WEB_HEIGHT) / ROOM);
  const notes: HomeWebLayout["notes"] = [];
  for (let tries = 0; tries < count * 8 && notes.length < count; tries++) {
    const x = random() * span - HOME_WEB_PAST;
    const y = random() * HOME_WEB_HEIGHT;
    if (notes.some((note) => Math.hypot(note[0] - x, note[1] - y) < APART)) continue;
    notes.push([x, y, 2 + random() * 1.6]);
    // The design draws one number more for each note, which decides its topic there.
    random();
  }
  const links = notes.flatMap(([x, y], from) =>
    notes
      .map((note, to) => ({ to, far: Math.hypot(note[0] - x, note[1] - y) }))
      .filter(({ to, far }) => to > from && far < REACH)
      .sort((a, b) => a.far - b.far)
      .slice(0, LINKS)
      .map(({ to }): [number, number] => [from, to])
  );
  return { notes: notes.map(([x, y, r]) => [round(x), round(y), round(r)]), links };
}
