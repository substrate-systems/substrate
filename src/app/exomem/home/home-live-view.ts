"use client";

import { useSyncExternalStore } from "react";

// "Live view": saves and reads light up in the drawing behind Home. A choice about this screen,
// so it stays in this browser, and off until someone turns it on. The browser keeps the account
// that did, so another account that signs in here starts with it off, and takes it over with "on".
const KEY = "evermatter-live-view";
const listeners = new Set<() => void>();
/** The account, where the browser keeps none for us. */
let kept: string | null = null;

function onFor(): string | null {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return kept;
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

/** `account`: its support reference, which never changes. */
export function setLiveView(account: string, on: boolean) {
  kept = on ? account : null;
  try {
    if (on) window.localStorage.setItem(KEY, account);
    else window.localStorage.removeItem(KEY);
  } catch {
    /* It holds until the page goes. */
  }
  for (const notify of listeners) notify();
}

/** Off for an account that is not known yet. */
export function useLiveView(account: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => account !== null && onFor() === account,
    () => false
  );
}
