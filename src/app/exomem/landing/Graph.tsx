"use client";

import { useEffect, useRef, useState, type PointerEvent } from "react";
import { AppMark } from "@/components/exomem/AppMark";
import { DotE } from "@/components/exomem/DotE";
import { useDrawing, usePointField } from "@/components/exomem/point-field/PointFieldProvider";
import { ball } from "@/components/exomem/point-field/drawings/ball";
import base from "./base.module.css";
import { centreInRow } from "./centre-in-row";
import styles from "./Graph.module.css";
import { Words } from "./said";
import { GRAPH_LINKS, GRAPH_NOTES, GRAPH_QUESTIONS } from "./story";
import { useSeen } from "./use-seen";

/** The ball turns to the answer first; then the light runs along each line of it. */
const TURN_MS = 750;
const LINE_MS = 520;
/** Long enough to stay lit until something else is asked. */
const STAYS = 1e9;

type Shown = { question: number; thinking: boolean } | { note: number } | null;

export function Graph() {
  const element = useRef<HTMLDivElement>(null);
  const pills = useRef<HTMLDivElement>(null);
  const field = usePointField();
  const [shown, setShown] = useState<Shown>(null);
  /** The point that was tapped, or -1. */
  const picked = useRef(-1);
  const asked = useRef(-1);
  const timers = useRef<number[]>([]);
  const later = (run: () => void, ms: number) =>
    timers.current.push(window.setTimeout(run, field?.reduced ? 0 : ms));
  const stopTimers = () => {
    timers.current.forEach((timer) => window.clearTimeout(timer));
    timers.current = [];
  };
  useEffect(() => stopTimers, []);

  const drawingRef = useDrawing((field) =>
    ball(field, {
      element: element.current!,
      nodes: GRAPH_NOTES,
      links: GRAPH_LINKS,
      // The light went out while another drawing had the points.
      onEnter: () => {
        if (asked.current >= 0) later(() => asked.current >= 0 && ask(asked.current), 350);
      },
    })
  );

  function ask(index: number) {
    const graph = drawingRef.current;
    if (!graph || !field) return;
    const { path } = GRAPH_QUESTIONS[index];
    stopTimers();
    asked.current = index;
    picked.current = -1;
    field.clearLight();
    graph.focus = -1;
    graph.answer = new Set(path.flat());
    const side = { x: 0, z: 0 };
    for (const note of graph.answer) {
      side.x += GRAPH_NOTES[note].place[0];
      side.z += GRAPH_NOTES[note].place[2];
    }
    graph.face(side);
    setShown({ question: index, thinking: true });
    centreInRow(pills.current!, index, !field.reduced);
    later(() => {
      if (field.shows(graph)) {
        field.lightPoint(path[0][0], STAYS);
        field.pulse(path, { gap: LINE_MS, duration: LINE_MS, stay: STAYS });
      }
      later(() => setShown({ question: index, thinking: false }), path.length * LINE_MS + 150);
    }, TURN_MS);
  }

  /** Shows one point and what is joined to it, or nothing for -1. */
  function pick(note: number) {
    const graph = drawingRef.current;
    if (!graph || !field) return;
    stopTimers();
    asked.current = -1;
    picked.current = note;
    field.clearLight();
    graph.answer = new Set();
    graph.focus = note;
    if (note < 0) {
      graph.face(null);
      return setShown(null);
    }
    graph.face({ x: GRAPH_NOTES[note].place[0], z: GRAPH_NOTES[note].place[2] });
    setShown({ note });
    field.pulse(
      GRAPH_LINKS.filter((link) => link.includes(note)).map(([a, b]) =>
        a === note ? [a, b] : [b, a]
      ),
      { gap: 90, duration: 480, stay: STAYS }
    );
    field.lightPoint(note, STAYS);
  }

  const seen = useRef(false);
  useSeen(element, 0.45, (inView) => {
    if (!inView || seen.current) return;
    seen.current = true;
    window.setTimeout(() => {
      if (asked.current < 0 && (drawingRef.current?.focus ?? -1) < 0) ask(0);
    }, 900);
  });

  const hand = useRef<{ x: number; y: number; moved: number } | null>(null);
  function move(event: PointerEvent) {
    const graph = drawingRef.current;
    if (!graph) return;
    if (hand.current) {
      const dx = event.clientX - hand.current.x;
      hand.current.moved = Math.max(hand.current.moved, Math.abs(dx));
      if (hand.current.moved > 4) graph.turn(dx, event.clientY - hand.current.y);
    } else if (event.pointerType === "mouse") {
      const over = graph.hit(event.clientX, event.clientY);
      element.current!.toggleAttribute("data-over", over >= 0);
      graph.focus = over < 0 ? picked.current : over;
      field?.wake();
    }
  }
  function lift(event: PointerEvent) {
    const graph = drawingRef.current;
    const moved = hand.current?.moved ?? Infinity;
    hand.current = null;
    if (!graph) return;
    graph.drop();
    if (moved >= 5) return;
    const note = graph.hit(event.clientX, event.clientY);
    // A tap beside the points leaves an answer standing.
    if (note >= 0 || asked.current < 0) pick(note);
  }

  const question = shown && "question" in shown ? GRAPH_QUESTIONS[shown.question] : null;
  const note = shown && "note" in shown ? GRAPH_NOTES[shown.note] : null;
  return (
    <section id="lp-viewer" className={`${base.section} ${styles.graph}`}>
      <div className={base.width}>
        <h2 className={base.title}>It sees what belongs together</h2>
        <div
          ref={pills}
          className={`${base.pills} ${base.swipeRow} ${styles.questions}`}
          role="group"
          aria-label="Ask something"
        >
          {GRAPH_QUESTIONS.map((each, index) => (
            <button
              key={each.question}
              type="button"
              className={base.pill}
              aria-pressed={each === question}
              onClick={() => ask(index)}
            >
              {each.question}
            </button>
          ))}
        </div>
      </div>
      <div
        ref={element}
        className={styles.ball}
        onPointerDown={(event) => {
          hand.current = { x: event.clientX, y: event.clientY, moved: 0 };
          drawingRef.current?.grab();
          if (event.pointerType === "mouse") event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={move}
        onPointerUp={lift}
        onPointerCancel={() => {
          hand.current = null;
          drawingRef.current?.drop();
        }}
        onPointerLeave={() => {
          if (hand.current || !drawingRef.current) return;
          drawingRef.current.focus = picked.current;
          element.current!.removeAttribute("data-over");
          field?.wake();
        }}
      >
        <div className={styles.under}>
          <div className={styles.answer} data-shown={shown ? "" : undefined}>
            {question ? <AppMark app={question.app} inChat /> : <DotE />}
            <p aria-live="polite">
              {shown && "thinking" in shown && shown.thinking && (
                <span className={styles.thinking} />
              )}
              {question && shown && "thinking" in shown && !shown.thinking && (
                <Words key={question.question} text={question.answer} />
              )}
              {note && (
                <>
                  <b>{note.name}</b>
                  {note.fact}
                </>
              )}
            </p>
          </div>
        </div>
      </div>
      <div className={base.width}>
        <dl className={base.spoken}>
          {GRAPH_NOTES.map(({ name, fact }) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{fact}</dd>
            </div>
          ))}
        </dl>
        <dl className={base.unscripted}>
          {GRAPH_QUESTIONS.map(({ question, answer }) => (
            <div key={question}>
              <dt>{question}</dt>
              <dd>{answer}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
