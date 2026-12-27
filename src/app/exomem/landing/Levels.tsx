"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { DotE } from "@/components/exomem/DotE";
import { clamp01 } from "@/components/exomem/point-field/math";
import base from "./base.module.css";
import { gripOn, LAST_LEVEL, levelAt, levelStep } from "./level-slider";
import styles from "./Levels.module.css";
import { LEVEL_EXAMPLES, LEVELS } from "./story";
import { useSeen } from "./use-seen";

const RECOMMENDED = 2;
/** When the levels play from the first to the recommended one, in ms after they come into view. */
const PLAY = [500, 1020];
/** Under this width a phone's line runs from edge to edge; the columns stack under the other. */
const PHONE = "(max-width: 699px)";
const STACKED = "(max-width: 1080px)";

export function Levels({ className }: { className: string }) {
  const [level, setLevel] = useState(RECOMMENDED);
  const box = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const label = useId();
  /** Where the mark stands, also between two levels while it is dragged. */
  const at = useRef(RECOMMENDED);
  const touched = useRef(false);
  const drag = useRef<{ x: number; grip: number; left: number; step: number; on: boolean } | null>(
    null
  );
  const dragged = useRef(false);

  function put(value: number) {
    at.current = value;
    line.current!.style.setProperty("--at", String(value));
  }
  function choose(next: number) {
    put(next);
    setLevel(next);
  }

  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((timer) => window.clearTimeout(timer)), []);
  useSeen(box, 0.6, (inView) => {
    if (!inView || touched.current) return;
    touched.current = true;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    choose(0);
    let expected = 0;
    timers.current = PLAY.map((ms, index) =>
      window.setTimeout(() => {
        // Somebody took over.
        if (at.current !== expected || drag.current) return;
        expected = index + 1;
        choose(expected);
      }, ms)
    );
  });

  function start(event: PointerEvent) {
    if (event.button) return;
    touched.current = true;
    dragged.current = false;
    const { left, width } = line.current!.getBoundingClientRect();
    const step = levelStep(width, matchMedia(PHONE).matches);
    drag.current = {
      x: event.clientX,
      grip: gripOn(event.clientX - left, step, at.current),
      left,
      step,
      on: false,
    };
  }
  function move(event: PointerEvent) {
    const hand = drag.current;
    if (!hand) return;
    if (!hand.on) {
      if (Math.abs(event.clientX - hand.x) < 4) return;
      hand.on = true;
      box.current!.setAttribute("data-dragging", "");
      if (event.pointerType === "mouse") line.current!.setPointerCapture(event.pointerId);
    }
    const value = levelAt(event.clientX - hand.left, hand.step, hand.grip);
    put(value);
    wirePaths().forEach((path, index) => {
      const { from } = LEVEL_EXAMPLES[index];
      path.style.strokeDashoffset = from ? String(1 - clamp01(value - from + 1)) : "";
    });
    setLevel(Math.round(value));
  }
  function end(event: PointerEvent, cancelled = false) {
    const hand = drag.current;
    drag.current = null;
    if (!hand) return;
    if (hand.on) {
      dragged.current = true;
      box.current!.removeAttribute("data-dragging");
      for (const path of wirePaths()) path.style.strokeDashoffset = "";
      choose(Math.round(at.current));
    } else if (!cancelled && !(event.target as Element).closest("button"))
      choose(Math.round(levelAt(event.clientX - hand.left, hand.step)));
  }
  function keys(event: KeyboardEvent) {
    const way = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key];
    if (!way) return;
    event.preventDefault();
    touched.current = true;
    const next = Math.max(0, Math.min(LAST_LEVEL, level + way));
    choose(next);
    line.current!.querySelectorAll("button")[next].focus();
  }

  const wirePaths = () => list.current!.querySelectorAll("path");
  const [wires, setWires] = useState<string[]>([]);
  useEffect(() => {
    const element = list.current!;
    const draw = () => {
      const own = element.getBoundingClientRect();
      const from = element.querySelector("svg")!.getBoundingClientRect();
      const stacked = matchMedia(STACKED).matches;
      const x0 = (stacked ? from.left + from.width / 2 : from.right + 9) - own.left;
      const y0 = (stacked ? from.bottom + 9 : from.top + from.height / 2) - own.top;
      const examples = [...element.querySelectorAll(`.${styles.example}`)];
      setWires(
        examples.map((example) => {
          const to = example.getBoundingClientRect();
          const x = to.left - own.left;
          const y = to.top + to.height / 2 - own.top;
          const bend = (x - x0) * 0.55;
          return stacked
            ? `M${x0} ${y0}V${y - 12}Q${x0} ${y} ${x0 + 12} ${y}H${x - 1}`
            : `M${x0} ${y0}C${x0 + bend} ${y0} ${x - bend} ${y} ${x - 1} ${y}`;
        })
      );
    };
    // Also runs once at the start, and when a font changes the height of a line.
    const sizes = new ResizeObserver(draw);
    sizes.observe(element);
    return () => sizes.disconnect();
  }, []);

  return (
    <div ref={box} id="levels" className={`${className} ${styles.levels}`}>
      <div>
        <h3 id={label} className={`${base.headline} ${styles.title}`}>
          You decide how much
        </h3>
        <p className={`${base.lede} ${styles.does}`} aria-live="polite">
          {LEVELS[level].does}
        </p>
        <div
          ref={line}
          className={styles.line}
          // Only the first place: from here on `put` moves the mark.
          style={{ "--at": RECOMMENDED } as CSSProperties}
          role="radiogroup"
          aria-labelledby={label}
          onPointerDown={start}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={(event) => end(event, true)}
          onKeyDown={keys}
        >
          <span className={styles.track} />
          <span className={styles.lit}>
            <i />
          </span>
          <span className={styles.mark} />
          {LEVELS.map(({ name }, index) => (
            <button
              key={name}
              type="button"
              className={styles.level}
              role="radio"
              aria-checked={index === level}
              tabIndex={index === level ? 0 : -1}
              onClick={() => {
                if (dragged.current) return;
                touched.current = true;
                choose(index);
              }}
            >
              <i />
              {name}
            </button>
          ))}
        </div>
        <dl className={base.unscripted}>
          {LEVELS.map(({ name, does }) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{does}</dd>
            </div>
          ))}
        </dl>
      </div>
      <ul ref={list} className={styles.said} data-joins={level > 0 ? "" : undefined}>
        <li className={styles.memory} aria-hidden="true">
          <DotE />
        </li>
        {LEVEL_EXAMPLES.map(({ said, does, from }) => (
          <li key={said} className={styles.example} data-on={from <= level ? "" : undefined}>
            {said}
            <span>{does}</span>
          </li>
        ))}
        <li className={styles.wires} aria-hidden="true">
          <svg>
            {wires.map((path, index) => (
              <path
                key={index}
                d={path}
                pathLength={1}
                data-on={LEVEL_EXAMPLES[index].from <= level ? "" : undefined}
                style={{ "--i": index } as CSSProperties}
              />
            ))}
          </svg>
        </li>
      </ul>
    </div>
  );
}
