"use client";

import { useRef } from "react";
import { FULL, FULL_ROW } from "@/components/exomem/dot-e";
import { useDrawing } from "@/components/exomem/point-field/PointFieldProvider";
import { assembledMark } from "@/components/exomem/point-field/drawings/assembled-mark";
import base from "./base.module.css";
import styles from "./closing.module.css";
import { EmailStart } from "./EmailStart";

/** The Dot E in whole steps from its top left dot. */
const STEP = 5.2;
const LEFT = Math.min(...FULL.map(([x]) => x));
const TOP = Math.min(...FULL.map(([, y]) => y));
const DOTS = FULL.map(
  ([x, y]) => [Math.round((x - LEFT) / STEP), Math.round((y - TOP) / STEP)] as const
);
const LIT_ROW = DOTS[FULL_ROW[0]][1];

/** The end of the page: every point comes together in the mark. */
export function End() {
  const mark = useRef<HTMLDivElement>(null);
  useDrawing((field) => assembledMark(field, { element: mark.current!, dots: DOTS, lit: LIT_ROW }));
  return (
    <section className={styles.end}>
      <div className={base.width}>
        <div ref={mark} className={styles.mark} />
        <h2 className={base.title}>
          <span className={base.line}>Grows with you. </span>
          <span className={base.line}>Stays true.</span>
        </h2>
        <div className={`${base.actions} ${styles.endActions}`}>
          <EmailStart />
        </div>
      </div>
    </section>
  );
}
