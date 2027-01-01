"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { HostedBrowserError, postPrivateJson } from "@/lib/exomem-hosted/hosted-browser";
import { useHome } from "./home-provider";

export type Read<T> =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "live"; value: T; at: number };

type Operation = "counts" | "topics" | "pages" | "page";
type Body = Record<string, unknown>;

const LOADING = { state: "loading" } as const;
/** The memory answers a person's apps through the same few places, so Library takes few. */
const AT_ONCE = 3;
/** A return to the tab after this long reads what is shown once again. */
const STALE_MS = 60_000;

const keyOf = (operation: Operation, body: Body) => `${operation} ${JSON.stringify(body)}`;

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
        this.next();
      });
    }
  }

  private async send(key: string, operation: Operation, body: Body) {
    try {
      const answer = await postPrivateJson(`/api/evermatter/cloud/library/${operation}`, {
        ...body,
        ...(this.tenantId ? { tenantId: this.tenantId } : {}),
      });
      if (this.lost) return;
      if (answer.state !== "live" || typeof answer.tenantId !== "string") throw new Error();
      this.tenantId = answer.tenantId;
      this.set(key, { state: "live", value: answer.value, at: Date.now() });
    } catch (error) {
      if (this.lost) return;
      if (error instanceof HostedBrowserError && (error.status === 401 || error.status === 403)) {
        this.lost = true;
        this.reads.clear();
        this.waiting.length = 0;
        for (const listener of this.listeners) listener();
      } else if (this.reads.get(key)?.state !== "live") this.set(key, { state: "failed" });
    }
  }
}

/** One read of Library, sent while the part that shows it is on the page; null sends nothing. */
export function useLibraryRead<T>(
  operation: Operation,
  body: Body | null,
  { refresh = true }: { refresh?: boolean } = {}
): Read<T> & { again: () => void } {
  const { library, goToSignIn } = useHome();
  const key = body && keyOf(operation, body);
  const load = useCallback(
    (again: boolean) => {
      if (key) library.load(operation, JSON.parse(key.slice(operation.length + 1)), again);
    },
    [library, operation, key]
  );
  useEffect(() => {
    if (!key) return;
    const leave = library.watch(key);
    load(false);
    const returned = () => {
      const read = library.get(key);
      if (
        refresh &&
        document.visibilityState === "visible" &&
        read?.state === "live" &&
        Date.now() - read.at > STALE_MS
      )
        load(true);
    };
    document.addEventListener("visibilitychange", returned);
    return () => {
      leave();
      document.removeEventListener("visibilitychange", returned);
    };
  }, [library, key, load, refresh]);
  const read = useSyncExternalStore(
    library.subscribe,
    () => (key ? library.get(key) : undefined),
    () => undefined
  );
  const lost = useSyncExternalStore(
    library.subscribe,
    () => library.lost,
    () => false
  );
  useEffect(() => {
    if (lost) void goToSignIn();
  }, [lost, goToSignIn]);
  return { ...((read ?? LOADING) as Read<T>), again: () => load(true) };
}
