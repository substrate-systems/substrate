"use client";

import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { FULL, FULL_ROW } from "./dot-e";
import styles from "./PairedTiles.module.css";

type PairedTilesProps = {
  /**
   * idle: asking · connecting: the line runs to the Evermatter tile and lights it · connected: it
   * stays lit · stopped: the line is cut.
   */
  state: "idle" | "connecting" | "connected" | "stopped";
  /** The app asking to connect. Omit when the person started on our site: only the Evermatter tile shows. */
  app?: { name: string; glyph: ReactNode; glyphSize: number };
  onMotionComplete?: (state: "connecting" | "connected") => void;
};

const [, TOP] = FULL[0];
/** From one row of the letter's dots to the next. */
const ROW = 5.2;

/** The app's tile, a line, and the Evermatter tile. */
export function PairedTiles({ state, app, onMotionComplete }: PairedTilesProps) {
  const tiles = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!onMotionComplete || (state !== "connecting" && state !== "connected")) return;
    let active = true;
    let timer = 0;
    const frame = requestAnimationFrame(() => {
      const animations = tiles.current?.getAnimations({ subtree: true }) ?? [];
      const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (state === "connecting" || reduced || !animations.length) {
        // One complete visible cycle survives a fast provider response; reduced motion settles statically.
        const duration = reduced
          ? 140
          : Math.max(
              140,
              ...animations.map(
                (animation) => Number(animation.effect?.getComputedTiming().endTime) || 0
              )
            );
        timer = window.setTimeout(() => active && onMotionComplete(state), duration);
      } else {
        const finite = animations.filter(
          (animation) => animation.effect?.getTiming().iterations !== Infinity
        );
        void Promise.allSettled(finite.map((animation) => animation.finished)).then(() => {
          if (active) onMotionComplete(state);
        });
      }
    });
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [state, onMotionComplete]);
  return (
    <div ref={tiles} className={`${styles.tiles} ${state === "idle" ? "" : styles[state]}`}>
      {app && (
        <>
          <div className={styles.tile} title={app.name} style={{ fontSize: app.glyphSize }}>
            <span aria-hidden="true">{app.glyph}</span>
            <span className="sr-only">{app.name}</span>
          </div>
          <div className={styles.pair} />
        </>
      )}
      <div className={`${styles.tile} ${styles.own}`} data-own-tile>
        <svg
          className={styles.letters}
          viewBox="11.4 6.2 25.2 35.6"
          role="img"
          aria-label="Evermatter"
        >
          {FULL.map(([x, y], index) => (
            <circle
              key={index}
              cx={x}
              cy={y}
              r="2.2"
              className={FULL_ROW.includes(index) ? styles.middle : undefined}
              // The dots take the light from the top row down.
              style={{ "--row": Math.round((y - TOP) / ROW) } as CSSProperties}
            />
          ))}
        </svg>
      </div>
    </div>
  );
}
