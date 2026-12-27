"use client";

import { useEffect, useRef, type RefObject } from "react";

/** Calls `seen` each time the share of the element in the window crosses `share`. */
export function useSeen(
  element: RefObject<Element | null>,
  share: number,
  seen: (inView: boolean) => void
) {
  const latest = useRef(seen);
  useEffect(() => {
    latest.current = seen;
  });
  useEffect(() => {
    if (!element.current) return;
    const observer = new IntersectionObserver(([entry]) => latest.current(entry.isIntersecting), {
      threshold: share,
    });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [element, share]);
}
