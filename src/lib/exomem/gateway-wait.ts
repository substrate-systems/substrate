/**
 * How long the gateway lets a call wait for a free slot, its login lookup included.
 *
 * Whoever calls the gateway waits this much longer for an answer, and each limit around a call is
 * longer than the one inside it. Otherwise Home could report a change as failed while the memory
 * makes it. The routes of Home have a `maxDuration` beyond these limits; Next.js reads only a literal
 * there, so gateway-wait.test.ts compares the numbers.
 */
export const GATEWAY_WAIT_MS = 10_000;

/** One call of Home's server: the wait, and the time that the memory has for its answer. */
export const HOME_CALL_MS = GATEWAY_WAIT_MS + 5_000;
/** A person waits for a list or a search of their own memory, and a large one takes longer. */
export const HOME_LIBRARY_MS = GATEWAY_WAIT_MS + 12_000;
/** A save answers after its files commit, which takes longer than a read on a large vault. */
export const HOME_SAVE_MS = GATEWAY_WAIT_MS + 15_000;

/** The browser's limit for one read of the memory. */
export const BROWSER_READ_MS = HOME_LIBRARY_MS + 3_000;
/** The browser's limit for a pasted text. The server's answer "unknown" arrives first. */
export const BROWSER_PASTE_MS = HOME_SAVE_MS + 5_000;
/** The browser's limit for a connection, whose route also asks the other service. */
export const BROWSER_CONNECT_MS = HOME_SAVE_MS + 25_000;
