"use client";

import { useEffect, useRef, useState, type PointerEvent } from "react";
import { DotE } from "@/components/exomem/DotE";
import { useDrawing, usePointField } from "@/components/exomem/point-field/PointFieldProvider";
import { sideBySide } from "@/components/exomem/point-field/drawings/side-by-side";
import { CLIENT_FAMILY_NAMES } from "@/lib/exomem-hosted/client-platforms";
import base from "./base.module.css";
import { centreInRow } from "./centre-in-row";
import { YouSay, Words } from "./said";
import styles from "./SameQuestion.module.css";
import { SAME_QUESTIONS, type SameQuestion as Question } from "./story";
import { swipeEnds } from "./swipe";
import { useSeen } from "./use-seen";

const SETTLE = { duration: 300, easing: "cubic-bezier(.2,.8,.2,1)" };
const STILL = { x: 0, alpha: 1 };

const sourceOf = ({ from }: Question) =>
  `You said it on ${from.date}, in ${CLIENT_FAMILY_NAMES[from.app]}`;

export function SameQuestion() {
  const compare = useRef<HTMLDivElement>(null);
  const answers = useRef<HTMLDivElement>(null);
  const heap = useRef<HTMLDivElement>(null);
  const web = useRef<HTMLDivElement>(null);
  const pills = useRef<HTMLDivElement>(null);
  // `round` plays an answer again, also when it is the same one.
  const [shown, setShown] = useState({ index: 0, round: 0 });
  const question = SAME_QUESTIONS[shown.index];
  const field = usePointField();
  const moving = useRef(false);

  /** Where the cards are while a finger or an animation moves them. */
  const shift = () => {
    if (!moving.current || !answers.current) return STILL;
    const { transform, opacity } = getComputedStyle(answers.current);
    return { x: new DOMMatrix(transform).e, alpha: Number(opacity) };
  };
  const drawingRef = useDrawing((field) =>
    sideBySide(field, {
      element: compare.current!,
      heap: heap.current!,
      web: web.current!,
      heapLabel: "Lost in old chats",
      names: question.names,
      shift,
    })
  );
  // The drawing moves with the cards for as long as they move.
  useEffect(() => field?.follow(() => moving.current), [field]);

  function show(index: number) {
    setShown(({ round }) => ({ index, round: round + 1 }));
    drawingRef.current?.again(SAME_QUESTIONS[index].names);
    centreInRow(pills.current!, index, !field?.reduced);
  }

  const shownIndex = useRef(0);
  useEffect(() => {
    shownIndex.current = shown.index;
  }, [shown.index]);

  const seen = useRef(false);
  useSeen(answers, 0.5, (inView) => {
    if (!inView || seen.current) return;
    seen.current = true;
    setTimeout(() => show(shownIndex.current), 700);
  });

  const swipe = useRef<{ x: number; y: number; at: number; dx: number; on: boolean } | null>(null);
  const animation = useRef<Animation | null>(null);

  function play(frames: Keyframe[], options: KeyframeAnimationOptions, after?: () => void) {
    moving.current = true;
    field?.wake();
    const current = answers.current!.animate(frames, options);
    animation.current = current;
    current.finished.then(
      () => {
        if (animation.current !== current) return;
        if (after) {
          after();
          current.cancel();
        } else moving.current = false;
      },
      // Cancelled: a finger took the cards.
      () => {}
    );
  }

  function start(event: PointerEvent) {
    if (event.pointerType === "mouse") return;
    swipe.current = { x: event.clientX, y: event.clientY, at: event.timeStamp, dx: 0, on: false };
  }
  function move(event: PointerEvent) {
    const finger = swipe.current;
    if (!finger || event.pointerType === "mouse") return;
    finger.dx = event.clientX - finger.x;
    if (!finger.on) {
      if (Math.abs(finger.dx) < 8 || Math.abs(finger.dx) < Math.abs(event.clientY - finger.y))
        return;
      finger.on = true;
      finger.x = event.clientX;
      finger.dx = 0;
      moving.current = true;
      animation.current?.cancel();
      animation.current = null;
    }
    answers.current!.style.transform = `translate3d(${finger.dx * 0.8}px, 0, 0)`;
    field?.wake();
  }
  function end(event: PointerEvent, cancelled = false) {
    const finger = swipe.current;
    swipe.current = null;
    if (!finger?.on) return;
    const place = `translate3d(${finger.dx * 0.8}px, 0, 0)`;
    answers.current!.style.transform = "";
    const direction = cancelled ? 0 : swipeEnds(finger.dx, event.timeStamp - finger.at);
    if (field?.reduced) {
      moving.current = false;
      if (direction) step(direction);
      return;
    }
    if (!direction) return play([{ transform: place }, { transform: "none" }], SETTLE);
    const far = (share: number) => `translate3d(${direction * share * innerWidth}px, 0, 0)`;
    play(
      [
        { transform: place, opacity: 1 },
        { transform: far(-0.45), opacity: 0 },
      ],
      { duration: 130, easing: "ease-in", fill: "forwards" },
      () => {
        step(direction);
        play(
          [
            { transform: far(0.4), opacity: 0 },
            { transform: "none", opacity: 1 },
          ],
          { ...SETTLE, duration: 340 }
        );
      }
    );
  }
  function step(direction: 1 | -1) {
    const count = SAME_QUESTIONS.length;
    show((shownIndex.current + direction + count) % count);
  }

  return (
    <section id="twice" className={base.section}>
      <div className={base.width}>
        <h2 className={base.title}>
          The same question,
          <br />
          with and without
        </h2>
        <div ref={compare} className={styles.compare}>
          <div className={styles.ask}>
            <div
              ref={pills}
              className={`${base.pills} ${base.swipeRow} ${base.scripted}`}
              role="group"
              aria-label="Pick a question"
            >
              {SAME_QUESTIONS.map(({ label }, index) => (
                <button
                  key={label}
                  type="button"
                  className={base.pill}
                  aria-pressed={index === shown.index}
                  onClick={() => show(index)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className={styles.question}>
              <span className={base.mono}>You ask your AI app</span>
              <YouSay className={styles.bubble}>{question.question}</YouSay>
            </div>
            <div className={styles.fork} aria-hidden="true">
              <i className={styles.toWithout} />
              <i className={styles.toWith} />
            </div>
          </div>
          <div
            ref={answers}
            className={styles.answers}
            onPointerDown={start}
            onPointerMove={move}
            onPointerUp={end}
            onPointerCancel={(event) => end(event, true)}
          >
            <div className={styles.answer}>
              <h3>Without Evermatter</h3>
              <p className={styles.verdict}>It has to ask you</p>
              <div ref={heap} />
              <p className={styles.reply}>
                <Words key={shown.round} text={question.without} />
              </p>
              <div className={styles.source}>
                <i />
                You told it before, in a chat that is long gone
              </div>
            </div>
            <div className={`${styles.answer} ${styles.with}`}>
              <h3>
                <DotE />
                With Evermatter
              </h3>
              <p className={styles.verdict}>It already knows</p>
              <div ref={web} />
              <p className={styles.reply}>
                <Words key={shown.round} text={question.with} />
              </p>
              <div className={styles.source}>
                <i />
                <span>
                  <b>{question.from.name}</b>
                  {sourceOf(question)}
                </span>
              </div>
            </div>
          </div>
        </div>
        <dl className={base.unscripted}>
          {SAME_QUESTIONS.slice(1).map((each) => (
            <div key={each.label}>
              <dt>{each.question}</dt>
              <dd>Without Evermatter: {each.without}</dd>
              <dd>
                With Evermatter: {each.with} {sourceOf(each)}.
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
