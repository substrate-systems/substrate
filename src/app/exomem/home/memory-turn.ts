import { BROWSER_READ_MS } from "@/lib/exomem/gateway-wait";

/**
 * The memory answers all of a person's Home through four places. Every part of Home that reads it
 * shares two: a large memory answers several reads at once more slowly than one after the other, and
 * a change a person makes meanwhile finds a place free.
 */
const AT_ONCE = 2;

type Turn = { behind: boolean; go: () => void };
const running = { all: 0, behind: 0 };
const waiting: Turn[] = [];

/**
 * What stands behind the page takes one place while the page has reads on their way, and two while
 * it has none. The next free place goes to the page.
 */
const free = ({ behind }: Turn) => {
  if (running.all >= AT_ONCE) return false;
  const page = running.behind < running.all || waiting.some((turn) => !turn.behind);
  return !behind || running.behind < (page ? 1 : 2);
};

function take({ behind }: Turn) {
  running.all += 1;
  if (behind) running.behind += 1;
}

/** The page's own reads go first, and otherwise each goes in the order in which it was asked. */
function next() {
  for (;;) {
    const turn = waiting.find((each) => !each.behind && free(each)) ?? waiting.find(free);
    if (!turn) return;
    waiting.splice(waiting.indexOf(turn), 1);
    take(turn);
    turn.go();
  }
}

/**
 * Sends a read of the memory as soon as a place is free. `behind` is for what a page does not wait
 * for, such as the news.
 */
export async function inMemoryTurn<T>(
  send: (deadline: AbortSignal) => Promise<T>,
  { behind = false }: { behind?: boolean } = {}
): Promise<T> {
  const turn: Turn = { behind, go: () => {} };
  if (free(turn)) take(turn);
  else await new Promise<void>((go) => waiting.push({ ...turn, go }));
  try {
    // Reads that never end would hold every place. The server itself stops sooner.
    return await send(AbortSignal.timeout(BROWSER_READ_MS));
  } finally {
    running.all -= 1;
    if (behind) running.behind -= 1;
    next();
  }
}
