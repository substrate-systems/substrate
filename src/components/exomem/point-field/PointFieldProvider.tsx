"use client";

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { joinThemeTurn } from "../theme-turn";
import { PHONE_WIDTH, PointField } from "./engine";
import { edges } from "./drawings/edges";
import type { Drawing } from "./types";
import styles from "./PointFieldProvider.module.css";

const Field = createContext<PointField | null>(null);

/**
 * Gives a page its one canvas. The parent must be positioned and as high as the page; its content
 * goes on top with a z-index of 1. The parts of the page add their drawings with `useDrawing`.
 */
export function PointFieldProvider({
  still = false,
  children,
}: {
  /** A page for reading: what is drawn in its margins stands still. */
  still?: boolean;
  children: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const [field, setField] = useState<PointField | null>(null);
  const stop = useRef(() => {});
  // In the same turn as the page goes: a frame after it would look for elements that are gone.
  useLayoutEffect(() => () => stop.current(), []);

  useEffect(() => {
    // Without a 2D canvas the page has no drawings; its words and controls stand without them.
    if (!canvas.current!.getContext("2d")) return;
    let current: PointField | null = null;
    let leaveTurn = () => {};
    const start = () => {
      leaveTurn();
      current?.destroy();
      current = new PointField(canvas.current!, layer.current!, edges);
      leaveTurn = joinThemeTurn(current);
      setField(current);
    };
    start();
    // A phone has fewer points and its own layouts, so a turned phone starts again.
    const phone = matchMedia(`(max-width: ${PHONE_WIDTH - 1}px)`);
    phone.addEventListener("change", start);
    stop.current = () => {
      phone.removeEventListener("change", start);
      leaveTurn();
      current?.destroy();
    };
    return () => stop.current();
  }, []);
  useEffect(() => field?.setStill(still), [field, still]);

  return (
    <Field.Provider value={field}>
      <div ref={layer} className={styles.layer} aria-hidden="true" data-alive>
        <canvas ref={canvas} className={styles.canvas} />
      </div>
      {children}
    </Field.Provider>
  );
}

/** The page's point field, or null until the browser has one. */
export function usePointField(): PointField | null {
  return useContext(Field);
}

/**
 * Adds a drawing while the component is mounted. `make` runs once per field, in the browser, so
 * it can read elements from refs. The returned ref holds the drawing while there is one.
 *
 * The field outlives the parts of a page, so whatever they give it goes in a layout effect: it
 * leaves in the same turn as they do, and no later frame looks for elements that are gone.
 */
export function useDrawing<T extends Drawing>(make: (field: PointField) => T) {
  const field = usePointField();
  const drawing = useRef<T | null>(null);
  const latest = useRef(make);
  useLayoutEffect(() => {
    latest.current = make;
  });
  useLayoutEffect(() => {
    if (!field) return;
    const made = latest.current(field);
    const remove = field.add(made);
    drawing.current = made;
    return () => {
      drawing.current = null;
      remove();
    };
  }, [field]);
  return drawing;
}
