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
  const [value, setValue] = useState<T>(
    () => (library.placeAt(placeOf(window.history.state), part) as T | undefined) ?? first
  );
  const keep = (next: T) => {
    setValue(next);
    let place = placeOf(window.history.state);
    if (!place) {
      place = crypto.randomUUID();
      window.history.replaceState({ ...window.history.state, place }, "");
    }
    library.keepPlace(place, part, next);
  };
  return [value, keep];
}
