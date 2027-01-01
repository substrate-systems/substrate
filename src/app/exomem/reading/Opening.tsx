"use client";

import { useRef, useState, type ReactNode } from "react";
import { useDrawing } from "@/components/exomem/point-field/PointFieldProvider";
import { shape } from "@/components/exomem/point-field/drawings/shape";
import base from "../landing/base.module.css";
import { usePictureSwipe } from "../landing/use-picture-swipe";
import { useTour } from "../landing/use-tour";
import { PICTURES, type PictureName } from "./pictures";
import styles from "./reading.module.css";

/** One thing the page says, and what the points draw for it. */
export type SummaryPoint = { picture: PictureName; title: string; detail: ReactNode };

/** What stands beside the title: one picture, or a summary whose points have one each. */
export type OpeningDrawing =
  | { picture: PictureName; summary?: undefined }
  | { picture?: undefined; summary: readonly SummaryPoint[] };

const EACH_MS = 2000;
/** How hard the points shake: gently by itself, more for somebody's own choice. */
const BY_ITSELF = 9;
const BY_HAND = 22;

export function Opening({
  title,
  note,
  picture,
  summary = [],
}: { title: string; note: string } & OpeningDrawing) {
  const box = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const drawing = useDrawing((field) =>
    shape(field, {
      element: box.current!,
      first: PICTURES[picture ?? summary[index].picture],
      besideWeb: true,
    })
  );
  function show(next: number, force = BY_ITSELF) {
    setIndex(next);
    drawing.current?.show(PICTURES[summary[next].picture], force);
  }
  const stop = useTour(box, { share: 0.4, count: summary.length, everyMs: EACH_MS, show });
  function choose(next: number) {
    stop();
    if (next !== index) show(next, BY_HAND);
  }
  const swipe = usePictureSwipe(drawing, {
    started: stop,
    turn: (direction) => show((index + direction + summary.length) % summary.length, BY_HAND),
  });

  return (
    <div className={styles.opening} data-summary={summary.length ? "" : undefined}>
      <div>
        <h1 className={base.display}>{title}</h1>
        <p className={`${base.mono} ${styles.note}`}>{note}</p>
        {summary.length > 0 && (
          <div className={styles.summary} role="group" aria-label="In short">
            {summary.map((point, i) => (
              <button
                key={point.title}
                type="button"
                aria-pressed={i === index}
                onClick={() => choose(i)}
                onFocus={() => choose(i)}
                onPointerEnter={(event) => event.pointerType === "mouse" && choose(i)}
              >
                <b>{point.title}</b>
                <span>{point.detail}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div
        ref={box}
        className={styles.picture}
        aria-hidden="true"
        {...(summary.length ? swipe : undefined)}
      />
    </div>
  );
}
