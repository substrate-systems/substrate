"use client";

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AliveGraph, fireAlive, type AliveEvent } from "@/components/exomem/AliveGraph";
import {
  HOME_WEB_HEIGHT,
  HOME_WEB_PAST,
  type HomeWebLayout,
  homeWebLayout,
} from "./home-web-layout";
import styles from "./home-web.module.css";

const ID = "home-web";
/** Light runs only where the page shows the web: beside the tiles, the text and the controls. */
const COVERS = "[data-alive-surface]";
/** So far from the pointer (px), and so many of them, notes lean to it. */
const LEAN = { reach: 150, notes: 4 };
/** Over these the pointer means what stands there, not the web behind it. */
const NOT_THE_WEB = "a, button, input, textarea, select, section, dialog, [role='menu']";

/** Drawn once for each width: Home renders again with every tick of its clock. */
const Drawing = memo(function Drawing({
  layout,
  width,
  live,
}: {
  layout: HomeWebLayout;
  width: number;
  live: boolean;
}) {
  const span = width + 2 * HOME_WEB_PAST;
  return (
    <AliveGraph
      id={ID}
      className={styles.drawing}
      style={{ left: -HOME_WEB_PAST, width: span, height: HOME_WEB_HEIGHT }}
      nodes={layout.notes}
      edges={layout.links}
      viewBox={`${-HOME_WEB_PAST} 0 ${span} ${HOME_WEB_HEIGHT}`}
      state={live ? "live" : "still"}
      ambient={false}
    />
  );
});

/** While nothing else moves, a mouse beside the page's content draws the closest notes to it. */
function Lean({ layout }: { layout: HomeWebLayout }) {
  const host = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const svg = host.current!;
    const surface = svg.closest("[data-alive-surface]");
    if (!surface) return;
    let frame = 0;
    const leave = () => {
      cancelAnimationFrame(frame);
      svg.replaceChildren();
    };
    const move = (event: Event) => {
      const { clientX, clientY, pointerType, target } = event as PointerEvent;
      cancelAnimationFrame(frame);
      if (pointerType !== "mouse" || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      if ((target as Element).closest(NOT_THE_WEB)) return leave();
      frame = requestAnimationFrame(() => {
        const box = svg.getBoundingClientRect();
        const [px, py] = [clientX - box.left, clientY - box.top];
        const close = layout.notes
          .map((note) => ({ note, far: Math.hypot(note[0] - px, note[1] - py) }))
          .filter(({ far }) => far < LEAN.reach)
          .sort((a, b) => a.far - b.far)
          .slice(0, LEAN.notes);
        svg.replaceChildren(
          ...close.flatMap(({ note: [x, y, r], far }) => {
            const line = document.createElementNS(svg.namespaceURI, "line");
            const dot = document.createElementNS(svg.namespaceURI, "circle");
            const set = (element: Element, values: Record<string, number>) =>
              Object.entries(values).forEach(([name, value]) =>
                element.setAttribute(name, value.toFixed(2))
              );
            set(line, { x1: px, y1: py, x2: x, y2: y, opacity: 0.6 * (1 - far / LEAN.reach) });
            set(dot, { cx: x, cy: y, r: r + 0.8, opacity: 1 - far / (LEAN.reach + 20) });
            return [line, dot];
          })
        );
      });
    };
    surface.addEventListener("pointermove", move, { passive: true });
    surface.addEventListener("pointerleave", leave);
    return () => {
      surface.removeEventListener("pointermove", move);
      surface.removeEventListener("pointerleave", leave);
      leave();
    };
  }, [layout]);
  return <svg ref={host} className={styles.lean} />;
}

/**
 * The web behind every page of Home. It is still; with Live view on, light runs through it for
 * real activity, and for nothing else. It stands above the pages, so a change of page leaves it.
 */
export function HomeWeb({
  live = false,
  lost = false,
  reading = false,
  activity,
}: {
  live?: boolean;
  /** Evermatter cannot be reached. */
  lost?: boolean;
  /** The page is there to be read: the web stays beside its text. */
  reading?: boolean;
  activity?: AliveEvent & { key: string };
}) {
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = host.current!;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const layout = useMemo(() => (width ? homeWebLayout(width) : null), [width]);
  const lastEvent = useRef<string | null>(null);
  useEffect(() => {
    if (!live || !activity || activity.key === lastEvent.current) return;
    // Home supplies only newly observed events, after its initial history read.
    lastEvent.current = activity.key;
    fireAlive(ID, { ...activity, clear: COVERS });
  }, [activity, live]);
  return (
    <div
      ref={host}
      className={`${styles.web}${live ? ` ${styles.live}` : ""}${lost ? ` ${styles.lost}` : ""}${reading ? ` ${styles.reading}` : ""}`}
      aria-hidden="true"
    >
      {layout && <Drawing layout={layout} width={width} live={live} />}
      {layout && !live && !lost && <Lean layout={layout} />}
    </div>
  );
}
