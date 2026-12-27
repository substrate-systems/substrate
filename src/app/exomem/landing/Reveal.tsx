"use client";

import { useEffect, useRef, type ReactNode } from "react";

/**
 * Marks the things inside it as they are read: `data-in` once each has shown a third of itself,
 * and on a touch screen `data-current` while it crosses the middle, where a mouse would hover.
 * `each` selects them; without it the wrapper itself is the thing.
 */
export function Reveal({
  as: Tag = "div",
  each,
  current,
  className,
  children,
}: {
  as?: "div" | "ol" | "ul";
  each?: string;
  /** What to mark on a touch screen. */
  current?: string;
  className: string;
  children: ReactNode;
}) {
  const wrapper = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = wrapper.current!;
    const shown = new IntersectionObserver(
      (entries) => {
        for (const { isIntersecting, target } of entries)
          if (isIntersecting) {
            target.setAttribute("data-in", "");
            shown.unobserve(target);
          }
      },
      { threshold: 0.35 }
    );
    for (const target of each ? element.querySelectorAll(each) : [element]) shown.observe(target);

    const middle = new IntersectionObserver(
      (entries) => {
        for (const { isIntersecting, target } of entries)
          target.toggleAttribute("data-current", isIntersecting);
      },
      { rootMargin: "-49.6% 0px" }
    );
    if (current && matchMedia("(pointer: coarse)").matches)
      for (const target of element.querySelectorAll(current)) middle.observe(target);
    return () => {
      shown.disconnect();
      middle.disconnect();
    };
  }, [each, current]);
  return (
    <Tag ref={wrapper as never} className={className}>
      {children}
    </Tag>
  );
}
