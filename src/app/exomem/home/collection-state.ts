"use client";

import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { CollectionGroups, Refused } from "@/lib/exomem-hosted/cloud-collections";
import { refused } from "./collection-reads";
import {
  type CollectionView,
  type Field,
  isCurrency,
  readView,
  writeView,
} from "./collection-view";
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
  const show = useCallback((next: Partial<CollectionView>, instead = false) => {
    const words = writeView({ ...readView(behindHash()), ...next });
    if (words === behindHash()) return;
    const to = words ? `#${words}` : window.location.pathname;
    // A phrase that grows while it is typed is one step for Back.
    if (instead) window.history.replaceState(null, "", to);
    else window.history.pushState(null, "", to);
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

const wordsBody = (id: string, field: Field) => ({
  id,
  by: { field: field.name },
  measure: { op: "count" },
  plain: true,
});

/**
 * A field with the words that it holds. The memory lists none for a field with fixed words, nor
 * for a text in its fast store. A reader has to know the fixed ones, which a table shows as plain
 * words, and a currency, which amounts wait for.
 */
export function useWords(id: string | undefined, field: Field | undefined): Field | undefined {
  const asks = id && field && !field.values && (field.type === "enum" || isCurrency(field));
  const words = useCollectionRead<CollectionGroups>(
    "collections/groups",
    asks ? wordsBody(id, field) : null
  );
  if (!field || !asks || words.state !== "live" || words.value.cut) return field;
  const values = words.value.groups.flatMap(({ value }) =>
    typeof value === "string" && value ? [value] : []
  );
  return { ...field, values };
}

/** How many values the rows of a field have, "none" as one of them, or null until that is known. */
export function useKinds(id: string, field: Field | undefined): number | null {
  const read = useCollectionRead<CollectionGroups>(
    "collections/groups",
    field ? wordsBody(id, field) : null
  );
  if (read.state !== "live" || read.value.cut) return null;
  return new Set(read.value.groups.map(({ value }) => value || null)).size;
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
