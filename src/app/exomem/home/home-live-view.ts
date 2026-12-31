"use client";

import { useSyncExternalStore } from "react";

// "Live view": saves and reads light up in the drawing behind Home. A choice about this screen,
// so it stays in this browser, and off until someone turns it on.
const KEY = "evermatter-live-view";
const listeners = new Set<() => void>();
/** The choice, where the browser keeps none for us. */
let kept: boolean | null = null;

function read(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "on";
  } catch {
    return kept ?? false;
  }
}

function subscribe(notify: () => void) {
  const elsewhere = (event: StorageEvent) => {
    if (event.key === KEY) notify();
  };
  listeners.add(notify);
  window.addEventListener("storage", elsewhere);
  return () => {
    listeners.delete(notify);
    window.removeEventListener("storage", elsewhere);
  };
}

export function setLiveView(on: boolean) {
  kept = on;
  try {
    window.localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    /* It holds until the page goes. */
  }
  for (const notify of listeners) notify();
}

export function useLiveView(): boolean {
  return useSyncExternalStore(subscribe, read, () => false);
}
