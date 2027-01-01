import { type Ask, everyGroup, everyRow, readPage } from "./collection-reads";
import { HostedBrowserError, postPrivateJson } from "@/lib/exomem-hosted/hosted-browser";
import { inMemoryTurn } from "./memory-turn";

export type Read<T> =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "live"; value: T; at: number };

export type Operation =
  | "counts"
  | "topics"
  | "pages"
  | "page"
  | `collections/${"list" | "fields" | "number" | keyof typeof GATHERED}`;
export type Body = Record<string, unknown>;

export type Trail = {
  of: "collections" | "plans";
  id: string;
  /** The question of the table, and where its page on hand stands in the whole. */
  body: Body;
  first: number;
  total: number;
  ids: (string | null)[];
  next: string | null;
  /** The view behind the "#" of the table, for the way back. */
  from: string;
};

/** What takes the memory several answers, which the page waits for as one. */
const GATHERED = { groups: everyGroup, all: everyRow, page: readPage } as const;

/** `all` also takes how far it reads, which every caller of it names. */
type Gathered = Body & Parameters<typeof everyRow>[1];

export const LOADING = { state: "loading" } as const;
/** The memory answers a person's apps through the same few places, so Library takes few. */
const AT_ONCE = 2;

export const keyOf = (operation: Operation, body: Body) => `${operation} ${JSON.stringify(body)}`;

/**
 * What Library has read, for as long as Home is open: a page that was read before opens at once.
 * It starts nothing by itself, and a read that nobody waits for any more is not sent.
 */
export class LibraryStore {
  private readonly reads = new Map<string, Read<unknown>>();
  private readonly watchers = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly pending = new Set<string>();
  private readonly waiting: { key: string; send: () => Promise<void> }[] = [];
  private running = 0;
  private tenantId: string | null = null;
  /** What the reader had turned to and searched for, by the place in the history. */
  private readonly places = new Map<string, unknown>();
  /** Set once the session has ended or belongs to someone else: nothing is shown or sent. */
  lost = false;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  get(key: string): Read<unknown> | undefined {
    return this.reads.get(key);
  }

  watch(key: string) {
    this.watchers.set(key, (this.watchers.get(key) ?? 0) + 1);
    return () => void this.watchers.set(key, this.watchers.get(key)! - 1);
  }

  load(operation: Operation, body: Body, again = false) {
    const key = keyOf(operation, body);
    const held = this.reads.get(key);
    if (this.lost || this.pending.has(key) || (held?.state === "live" && !again)) return;
    this.pending.add(key);
    if (held?.state !== "live") this.set(key, LOADING);
    this.waiting.push({ key, send: () => this.send(key, operation, body) });
    this.next();
  }

  placeAt(place: string | null, part: string): unknown {
    return place ? this.places.get(`${place} ${part}`) : undefined;
  }

  keepPlace(place: string, part: string, value: unknown) {
    this.places.set(`${place} ${part}`, value);
  }

  /** The table that a row was opened from, so that its page can lead on to the next one. */
  trail: Trail | null = null;
  follow(trail: Trail | null) {
    this.trail = trail;
  }

  /** The next part that shows this reads it again. */
  forget(operation: Operation, body: Body) {
    this.reads.delete(keyOf(operation, body));
  }

  private set(key: string, read: Read<unknown>) {
    this.reads.set(key, read);
    for (const listener of this.listeners) listener();
  }

  private next() {
    while (this.running < AT_ONCE) {
      const turn = this.waiting.shift();
      if (!turn) return;
      if (!this.watchers.get(turn.key)) {
        this.pending.delete(turn.key);
        if (this.reads.get(turn.key)?.state === "loading") this.reads.delete(turn.key);
        continue;
      }
      this.running += 1;
      void turn.send().finally(() => {
        this.running -= 1;
        this.pending.delete(turn.key);
        // A read that stopped on its way is either shown again by now, or begins anew later.
        if (this.reads.get(turn.key)?.state === "loading") {
          this.pending.add(turn.key);
          this.waiting.push(turn);
        }
        this.next();
      });
    }
  }

  /** The session has ended, or belongs to someone else: what was read goes at once. */
  close() {
    this.lost = true;
    this.trail = null;
    this.reads.clear();
    this.places.clear();
    this.waiting.length = 0;
    for (const listener of this.listeners) listener();
  }

  private async send(key: string, operation: Operation, body: Body) {
    // Between two answers the reader can have gone on to another question.
    const stopped = () => !this.watchers.get(key);
    const ask: Ask = (...question) =>
      stopped() ? Promise.reject(new Error("nobody waits")) : this.ask(...question);
    try {
      const gather = operation.replace("collections/", "");
      const value =
        operation !== gather && Object.hasOwn(GATHERED, gather)
          ? await GATHERED[gather as keyof typeof GATHERED](ask, body as Gathered)
          : await this.ask(operation, body);
      if (!this.lost) this.set(key, { state: "live", value, at: Date.now() });
    } catch {
      if (!this.lost && !stopped() && this.reads.get(key)?.state !== "live")
        this.set(key, { state: "failed" });
    }
  }

  /** One question to the memory. An ended session, or someone else's, closes the store. */
  readonly ask: Ask = async (operation, body) => {
    const place = operation.startsWith("collections/") ? operation : `library/${operation}`;
    try {
      // What takes several answers takes a place for each, so other parts of Home get their turn.
      const answer = await inMemoryTurn((deadline) => {
        // It can have waited for its turn since the session ended.
        if (this.lost) throw new Error();
        return postPrivateJson(
          `/api/evermatter/cloud/${place}`,
          { ...body, ...(this.tenantId ? { tenantId: this.tenantId } : {}) },
          "POST",
          { signal: deadline }
        );
      });
      if (answer.state !== "live" || typeof answer.tenantId !== "string") throw new Error();
      // The first reads leave together and name no account yet, so their answers are compared.
      if (this.tenantId && answer.tenantId !== this.tenantId) this.close();
      if (this.lost) throw new Error();
      this.tenantId = answer.tenantId;
      return answer.value;
    } catch (error) {
      if (
        !this.lost &&
        error instanceof HostedBrowserError &&
        (error.status === 401 || error.status === 403)
      )
        this.close();
      throw error;
    }
  };
}
