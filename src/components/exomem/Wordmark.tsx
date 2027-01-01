"use client";

import * as React from "react";
import { FULL, FULL_ROW, WORD_DOT_E_TRANSFORM, WORD_PATH, WORD_VIEWBOX } from "./dot-e";
import { Dots, useSettled, type MarkProps } from "./Mark";
import { markNumbers } from "./writing-e";
import styles from "./Mark.module.css";
const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(" ");

export interface WordmarkProps extends Omit<MarkProps, "size" | "small"> {
  /** Height in px. The header uses 17. */
  height?: number;
  /** Home supplies only newly observed recall/save events, never initial history. */
  activityKey?: string;
}

/** The logo: the word Evermatter with the Dot E as its capital. Every Mark state works here. */
export function Wordmark({
  height = 17,
  state = "rest",
  steps,
  step,
  value,
  breathe = false,
  label = "Evermatter",
  className,
  activityKey,
}: WordmarkProps) {
  const s = useSettled(state);
  const n = markNumbers(18, s, { steps, step, value });
  const cls = n.cls === "breathe" && !breathe ? "" : n.cls;
  return (
    <svg
      className={cx(
        `${styles.mark} ${styles.wordmark}`,
        cls && styles[cls],
        n.b > n.w && styles.writing,
        className
      )}
      viewBox={WORD_VIEWBOX}
      height={height}
      role={label ? "img" : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
      style={{
        ["--exo-L" as keyof React.CSSProperties]: 18,
        ["--exo-w" as keyof React.CSSProperties]: n.w,
        ["--exo-b" as keyof React.CSSProperties]: n.b,
        ["--exo-rest" as keyof React.CSSProperties]: n.rest,
      }}
    >
      <g transform={WORD_DOT_E_TRANSFORM}>
        <Dots pts={FULL} row={FULL_ROW} r={2.2} />
        {activityKey && (
          <g key={activityKey} className={styles.ripple} aria-hidden="true">
            {FULL_ROW.map((index, order) => (
              <circle
                key={index}
                cx={FULL[index][0]}
                cy={FULL[index][1]}
                r="2.2"
                style={{ animationDelay: `${order * 90}ms` }}
              />
            ))}
          </g>
        )}
      </g>
      <path className={styles.word} d={WORD_PATH} />
    </svg>
  );
}
