"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useHome } from "./home-provider";
import { type Body, keyOf, LOADING, type Operation, type Read } from "./library-store";

/** What is shown is read once more when it is older than this and the reader comes back to it. */
const STALE_MS = 60_000;

/** The session has ended, or belongs to someone else. */
export function useLost(): boolean {
  const { library } = useHome();
  return useSyncExternalStore(
    library.subscribe,
    () => library.lost,
    () => false
  );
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
    const old = () => {
      const read = library.get(key);
      return refresh && read?.state === "live" && Date.now() - read.at > STALE_MS;
    };
    // What was read before shows at once; an old answer is read again behind it.
    load(old());
    const returned = () => {
      if (document.visibilityState === "visible" && old()) load(true);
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
  const lost = useLost();
  useEffect(() => {
    if (lost) void goToSignIn();
  }, [lost, goToSignIn]);
  return { ...((read ?? LOADING) as Read<T>), again: () => load(true) };
}
