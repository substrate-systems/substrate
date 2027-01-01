"use client";

import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { Refused } from "@/lib/exomem-hosted/cloud-collections";
import { refused } from "./collection-reads";
import { type CollectionView, readView, writeView } from "./collection-view";
import { useLibraryRead } from "./library-reads";
import { behindHash } from "./library-name";
import type { Body, Operation } from "./library-store";

function subscribe(listener: () => void) {
  window.addEventListener("hashchange", listener);
  window.addEventListener("popstate", listener);
  return () => {
    window.removeEventListener("hashchange", listener);
    window.removeEventListener("popstate", listener);
  };
}

/**
 * How the reader looks at a collection. It stands behind the "#", which a browser never sends, so
 * Back, a reload and a link bring the view again and no log holds a filter.
 */
export function useCollectionView() {
  const path = usePathname();
  const hash = useSyncExternalStore(
    subscribe,
    () => behindHash(),
    () => ""
  );
  const view = useMemo(() => readView(hash), [hash]);
  const show = useCallback((next: Partial<CollectionView>) => {
    const words = writeView({ ...readView(behindHash()), ...next });
    if (words === behindHash()) return;
    window.history.pushState(null, "", words ? `#${words}` : window.location.pathname);
    // The browser says nothing of a change that a page makes itself.
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  }, []);
  return { view, show, path };
}
export type Show = ReturnType<typeof useCollectionView>["show"];

type Answer<T> =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "refused"; why: Refused["refused"] }
  | { state: "live"; value: T };

/** A read of a collection, where the memory can also say why it gives none. */
export function useCollectionRead<T extends object>(
  operation: Operation,
  body: Body | null,
  options?: { refresh?: boolean }
): Answer<T> & { again: () => void } {
  const read = useLibraryRead<T | Refused>(operation, body, options);
  if (read.state === "live")
    return refused(read.value)
      ? { state: "refused", why: read.value.refused, again: read.again }
      : { state: "live", value: read.value, again: read.again };
  return read;
}

/** What is open over the page closes with Escape and with a press elsewhere. */
export function useLeave(open: boolean, box: { current: HTMLElement | null }, leave: () => void) {
  useEffect(() => {
    if (!open) return;
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Escape also goes one page back in Home, so this press ends here.
      event.preventDefault();
      event.stopPropagation();
      leave();
      box.current?.querySelector("button")?.focus();
    };
    const press = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) leave();
    };
    document.addEventListener("keydown", key, true);
    document.addEventListener("pointerdown", press);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("pointerdown", press);
    };
  }, [open, box, leave]);
}
