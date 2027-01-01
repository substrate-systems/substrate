import { HostedBrowserError, postPrivateJson } from "@/lib/exomem-hosted/hosted-browser";
import { inMemoryTurn } from "./memory-turn";

export type Read<T> =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "live"; value: T; at: number };

export type Operation = "counts" | "topics" | "pages" | "page";
export type Body = Record<string, unknown>;

export const LOADING = { state: "loading" } as const;
/** The memory answers a person's apps through the same few places, so Library takes few. */
const AT_ONCE = 3;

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
  private readonly waiting: { key: string; send: (deadline: AbortSignal) => Promise<void> }[] = [];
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
    this.waiting.push({ key, send: (deadline) => this.send(key, operation, body, deadline) });
    this.next();
  }

  placeAt(place: string | null, part: string): unknown {
    return place ? this.places.get(`${place} ${part}`) : undefined;
  }

  keepPlace(place: string, part: string, value: unknown) {
    this.places.set(`${place} ${part}`, value);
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
      void inMemoryTurn(turn.send).finally(() => {
        this.running -= 1;
        this.pending.delete(turn.key);
        this.next();
      });
    }
  }

  /** The session has ended, or belongs to someone else: what was read goes at once. */
  close() {
    this.lost = true;
    this.reads.clear();
    this.places.clear();
    this.waiting.length = 0;
    for (const listener of this.listeners) listener();
  }

  private async send(key: string, operation: Operation, body: Body, deadline: AbortSignal) {
    // It can have waited for its turn since the session ended.
    if (this.lost) return;
    try {
      const answer = await postPrivateJson(
        `/api/evermatter/cloud/library/${operation}`,
        { ...body, ...(this.tenantId ? { tenantId: this.tenantId } : {}) },
        "POST",
        { signal: deadline }
      );
      if (this.lost) return;
      if (answer.state !== "live" || typeof answer.tenantId !== "string") throw new Error();
      // The first reads leave together and name no account yet, so their answers are compared.
      if (this.tenantId && answer.tenantId !== this.tenantId) return this.close();
      this.tenantId = answer.tenantId;
      this.set(key, { state: "live", value: answer.value, at: Date.now() });
    } catch (error) {
      if (this.lost) return;
      if (error instanceof HostedBrowserError && (error.status === 401 || error.status === 403))
        this.close();
      else if (this.reads.get(key)?.state !== "live") this.set(key, { state: "failed" });
    }
  }
}
