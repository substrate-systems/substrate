"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useHome } from "./home-provider";
import { type Body, keyOf, LOADING, type Operation, type Read } from "./library-store";

/** A return to the tab after this long reads what is shown once again. */
const STALE_MS = 60_000;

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
