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

function named(): string {
  try {
    return decodeURIComponent(window.location.hash.slice(1));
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
