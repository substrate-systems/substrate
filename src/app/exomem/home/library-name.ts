"use client";

import { usePathname } from "next/navigation";
import { useSyncExternalStore } from "react";

function subscribe(listener: () => void) {
  window.addEventListener("hashchange", listener);
  window.addEventListener("popstate", listener);
  return () => {
    window.removeEventListener("hashchange", listener);
    window.removeEventListener("popstate", listener);
  };
}

/**
 * What stands behind the "#". Next keeps the one that a page was first loaded with, and puts a later
 * one behind it ("#place#person"), so the last one counts. A name holds no "#" of its own.
 */
export const behindHash = (): string => window.location.hash.split("#").at(-1)!;

function named(): string {
  try {
    return decodeURIComponent(behindHash());
  } catch {
    return "";
  }
}

/**
 * The name behind the address, which only the browser knows: null until it has the page. The router
 * draws a new page before its address stands in the browser, and the last one's name is not its.
 */
export function useLibraryName(): string | null {
  const path = usePathname();
  return useSyncExternalStore<string | null>(
    subscribe,
    () => (window.location.pathname === path ? named() : null),
    () => null
  );
}
