"use client";

import { useEffect, useRef, type RefObject } from "react";
import { usePointField } from "@/components/exomem/point-field/PointFieldProvider";
import { useSeen } from "./use-seen";

/**
 * Goes through `count` things by itself once, from the second to the first again, while `share` of
 * the element is in view. The returned function ends it for good: somebody has touched them.
 */
export function useTour(
  element: RefObject<Element | null>,
  {
    share,
    count,
    everyMs,
    show,
  }: { share: number; count: number; everyMs: number; show: (index: number) => void }
) {
  const field = usePointField();
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const over = useRef(false);
  const step = useRef(0);
  const pause = () => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  };
  const stop = () => {
    over.current = true;
    pause();
  };
  useEffect(() => pause, []);
  useSeen(element, share, (inView) => {
    pause();
    if (!inView || over.current || count < 2 || !field || field.reduced) return;
    timer.current = setInterval(() => {
      if (document.hidden) return;
      step.current += 1;
      if (step.current >= count) stop();
      show(step.current % count);
    }, everyMs);
  });
  return stop;
}
