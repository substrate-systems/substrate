"use client";

import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { AppMark } from "@/components/exomem/AppMark";
import { useDrawing, usePointField } from "@/components/exomem/point-field/PointFieldProvider";
import { timeline } from "@/components/exomem/point-field/drawings/timeline";
import { sticks } from "@/components/exomem/point-field/sticks";
import { CLIENT_FAMILY_NAMES } from "@/lib/exomem-hosted/client-platforms";
import base from "./base.module.css";
import { Person } from "./said";
import { dateOf, MONTHS, partOfYear, YEAR, YEAR_ASKED, YEAR_KEPT } from "./story";
import styles from "./Year.module.css";

const EVENTS = YEAR.map((event) => ({
  at: partOfYear(event),
  height: event.height,
  name: event.name,
}));

export function Year() {
  const run = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const talk = useRef<HTMLDivElement>(null);
  const field = usePointField();
  // What the scroll last passed, or -1 before the first thing of the year.
  const [passed, setPassed] = useState(-1);
  const [ended, setEnded] = useState(false);
  const [asked, setAsked] = useState(YEAR_ASKED);
  const drawingRef = useDrawing((field) =>
    timeline(field, {
      element: line.current!,
      stage: stage.current!,
      sticksIn: run.current!,
      events: EVENTS,
      chosen: asked,
      kept: YEAR_KEPT,
      onReach: setPassed,
      onEnd: setEnded,
    })
  );

  function ask(index: number, atOnce = false) {
    setAsked(index);
    if (!drawingRef.current) return;
    drawingRef.current.chosen = index;
    drawingRef.current.reach(atOnce);
  }

  /** Where a finger went down, while it is down. */
  const finger = useRef<number | null>(null);
  function move(event: PointerEvent) {
    const year = drawingRef.current;
    if (!year) return;
    if (event.pointerType === "mouse") {
      year.hovered = year.hit(event.clientX, event.clientY);
      field?.wake();
    } else if (ended && finger.current !== null && Math.abs(event.clientX - finger.current) > 6) {
      const { left, width } = line.current!.getBoundingClientRect();
      const at = (event.clientX - left) / width;
      const away = (index: number) => Math.abs(EVENTS[index].at - at);
      const nearest = EVENTS.reduce((best, _, i) => (away(i) < away(best) ? i : best), 0);
      year.hovered = nearest;
      if (nearest !== asked) ask(nearest, true);
    }
  }
  function lift(event: PointerEvent) {
    if (event.pointerType === "mouse") return;
    const year = drawingRef.current;
    if (year && year.hovered >= 0) {
      year.hovered = -1;
      year.reach();
    }
    finger.current = null;
  }
  function leave() {
    if (drawingRef.current) drawingRef.current.hovered = -1;
    field?.wake();
  }

  function comeToEnd() {
    if (
      ended ||
      !run.current ||
      !sticks(stage.current!) ||
      !line.current!.matches(":focus-visible")
    )
      return;
    const { top, height } = run.current.getBoundingClientRect();
    scrollTo({ top: scrollY + top + height - innerHeight, behavior: "instant" });
  }
  function keys(event: KeyboardEvent) {
    const last = YEAR.length - 1;
    const next = {
      ArrowRight: asked + 1,
      ArrowUp: asked + 1,
      ArrowLeft: asked - 1,
      ArrowDown: asked - 1,
      Home: 0,
      End: last,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    ask(Math.max(0, Math.min(last, next)));
  }

  /** What the running light passed last; at the end, what was asked about. */
  const event = YEAR[ended || passed < 0 ? asked : passed];
  const question = YEAR[asked];
  return (
    <section id="year" className={base.section}>
      <div ref={run} className={styles.run}>
        <div ref={stage} className={styles.stage}>
          <div className={base.width}>
            <h2 className={base.title}>
              A year of small things,
              <br />
              there when you ask
            </h2>
          </div>
          <div
            ref={line}
            className={`${base.width} ${styles.line}`}
            role="slider"
            tabIndex={0}
            aria-label="Something you said during the year"
            aria-valuemin={1}
            aria-valuemax={YEAR.length}
            aria-valuenow={asked + 1}
            aria-valuetext={`${dateOf(question)}, ${question.name}`}
            onFocus={comeToEnd}
            onKeyDown={keys}
            onPointerMove={move}
            onPointerLeave={leave}
            onPointerDown={(event) => {
              if (event.pointerType !== "mouse") finger.current = event.clientX;
            }}
            onPointerUp={lift}
            onPointerCancel={lift}
            onClick={(event) => {
              const index = drawingRef.current?.hit(event.clientX, event.clientY) ?? -1;
              if (!ended || index < 0) return;
              ask(index);
              if (!field?.reduced)
                talk.current!.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 380 });
            }}
          >
            <div className={styles.months} aria-hidden="true">
              {MONTHS.map((month) => (
                <span key={month} className={base.mono}>
                  {month[0]}
                  <span className={styles.restOfMonth}>{month.slice(1, 3)}</span>
                </span>
              ))}
            </div>
          </div>
          <div className={base.width}>
            <div
              ref={talk}
              className={styles.talk}
              data-example
              data-phase={ended ? "ended" : passed >= 0 ? "running" : undefined}
            >
              <div
                key={ended ? "ended" : passed}
                className={`${styles.part} ${ended ? "" : styles.passing}`}
              >
                <div className={styles.who}>
                  <Person />
                  <b>You</b>
                  <span className={base.mono}>{dateOf(event)}</span>
                </div>
                <p>{event.told}</p>
              </div>
              <div className={styles.part}>
                <div className={styles.who}>
                  <Person />
                  <b>You</b>
                  <span className={`${base.mono} ${styles.asked}`}>
                    <span>31 December,</span> <span>a new chat</span>
                  </span>
                </div>
                <p>{question.asked}</p>
              </div>
              <div className={`${styles.part} ${styles.answer}`}>
                <div className={styles.who}>
                  <AppMark app="claude-ai" inChat />
                  <b>{CLIENT_FAMILY_NAMES["claude-ai"]}</b>
                </div>
                <p>{question.answer}</p>
              </div>
            </div>
            <ul className={base.spoken}>
              {YEAR.map((each) => (
                <li key={each.name}>
                  {dateOf(each)}: {each.told}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
