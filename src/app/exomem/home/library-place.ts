"use client";

import { useState } from "react";
import { useHome } from "./home-provider";

const placeOf = (state: unknown): string | null => {
  const place = (state as { place?: unknown } | null)?.place;
  return typeof place === "string" ? place : null;
};

/**
 * Where the reader was in a list, for the way back to it: Back opens the same page of the list and
 * the same search. The history holds only a number of its own; what was searched for stays in
 * memory and goes at sign-out.
 */
export function useLibraryPlace<T>(part: string, first: T): [T, (next: T) => void] {
  const { library } = useHome();
  const now = () => ({
    part,
    value: (library.placeAt(placeOf(window.history.state), part) as T | undefined) ?? first,
  });
  const [held, setHeld] = useState(now);
  // Another question of the same list has a place of its own.
  const { value } = held.part === part ? held : now();
  if (held.part !== part) setHeld({ part, value });
  const keep = (next: T) => {
    setHeld({ part, value: next });
    let place = placeOf(window.history.state);
    if (!place) {
      place = crypto.randomUUID();
      window.history.replaceState({ ...window.history.state, place }, "");
    }
    library.keepPlace(place, part, next);
  };
  return [value, keep];
}
