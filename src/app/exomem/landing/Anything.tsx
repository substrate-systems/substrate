"use client";

import { useEffect, useRef, useState, type PointerEvent } from "react";
import { useDrawing, usePointField } from "@/components/exomem/point-field/PointFieldProvider";
import { shape } from "@/components/exomem/point-field/drawings/shape";
import base from "./base.module.css";
import styles from "./Anything.module.css";
import { centreInRow } from "./centre-in-row";
import { Person } from "./said";
import { KINDS, ownKind } from "./story";
import { swipeEnds } from "./swipe";
import { useSeen } from "./use-seen";

/** How long each kind shows while the page goes through them by itself. */
const EACH_MS = 1550;

export function Anything() {
  const picture = useRef<HTMLDivElement>(null);
  const choose = useRef<HTMLDivElement>(null);
  const names = useRef<HTMLDivElement>(null);
  const field = usePointField();
  const [index, setIndex] = useState(0);
  const [own, setOwn] = useState("");
  const drawingRef = useDrawing((field) =>
    shape(field, {
      element: picture.current!,
      first: own.trim() ? { text: own.trim() } : { path: KINDS[index].path },
    })
  );

  function show(next: number) {
    setIndex(next);
    setOwn("");
    drawingRef.current?.show({ path: KINDS[next].path });
    centreInRow(names.current!, next, !field?.reduced);
  }
  function type(value: string) {
    setOwn(value);
    const name = value.trim();
    drawingRef.current?.show(name ? { text: name } : { path: KINDS[index].path });
  }

  /* The page goes through the kinds once by itself, until somebody touches them. */
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const over = useRef(false);
  const step = useRef(0);
  const pause = () => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  };
  const stop = () => {
    over.current = true;
    pause();
  };
  useEffect(() => pause, []);
  useSeen(choose, 0.6, (inView) => {
    pause();
    if (!inView || over.current || !field || field.reduced) return;
    timer.current = setInterval(() => {
      if (document.hidden) return;
      step.current += 1;
      if (step.current >= KINDS.length) stop();
      show(step.current % KINDS.length);
    }, EACH_MS);
  });

  /* On a phone the picture goes with the finger, and the next one comes in from the other side. */
  const finger = useRef<{ x: number; y: number; at: number; on: boolean } | null>(null);
  function move(event: PointerEvent) {
    const touch = finger.current;
    if (!touch || !drawingRef.current) return;
    const dx = event.clientX - touch.x;
    if (!touch.on) {
      if (Math.abs(dx) <= 8 || Math.abs(dx) <= Math.abs(event.clientY - touch.y)) return;
      touch.on = true;
      stop();
    }
    drawingRef.current.offset = dx;
    field?.wake();
  }
  function end(event: PointerEvent, cancelled = false) {
    const touch = finger.current;
    finger.current = null;
    if (!touch?.on || !drawingRef.current) return;
    const dx = event.clientX - touch.x;
    drawingRef.current.offset = 0;
    field?.wake();
    const direction = cancelled ? 0 : swipeEnds(dx, event.timeStamp - touch.at);
    if (!direction) return;
    show(((own.trim() ? 0 : index) + direction + KINDS.length) % KINDS.length);
    drawingRef.current.arrive(direction, dx);
  }

  const name = own.trim();
  const lists = [...KINDS, ...(name ? [ownKind(name)] : [])];
  return (
    <section id="any" className={base.section}>
      <div className={base.width}>
        <div className={styles.head}>
          <h2 className={base.title}>
            Keep anything.
            <br />
            Name it yourself.
          </h2>
          <p className={base.lede}>
            Tell your app what you want to keep track of. Evermatter makes the place for it.
          </p>
        </div>
        <div className={styles.kinds}>
          <div
            ref={choose}
            className={styles.choose}
            role="group"
            aria-label="Things to keep"
            onPointerDown={stop}
            onFocus={stop}
          >
            <div ref={names} className={`${styles.names} ${base.swipeRow}`}>
              {KINDS.map((kind, each) => (
                <button
                  key={kind.name}
                  type="button"
                  className={styles.name}
                  aria-pressed={!name && each === index}
                  onClick={() => show(each)}
                >
                  {kind.name}
                </button>
              ))}
            </div>
            <form
              className={`${styles.ownName} ph-no-capture`}
              onSubmit={(event) => {
                event.preventDefault();
                event.currentTarget.querySelector("input")?.blur();
              }}
            >
              <input
                value={own}
                maxLength={13}
                autoComplete="off"
                placeholder="or type yours"
                aria-label="Name your own"
                onChange={(event) => type(event.target.value)}
              />
            </form>
          </div>
          <div className={styles.show}>
            <div
              ref={picture}
              className={styles.picture}
              onPointerDown={(event) => {
                if (event.pointerType !== "mouse")
                  finger.current = {
                    x: event.clientX,
                    y: event.clientY,
                    at: event.timeStamp,
                    on: false,
                  };
              }}
              onPointerMove={move}
              onPointerUp={end}
              onPointerCancel={(event) => end(event, true)}
            />
            <div className={`${styles.lists} ph-no-capture`}>
              {lists.map((kind, each) => (
                <div
                  key={each < KINDS.length ? kind.name : "own"}
                  className={styles.list}
                  data-shown={(name ? each === KINDS.length : each === index) ? "" : undefined}
                >
                  <div className={styles.made}>
                    <Person />
                    <b>{kind.you}</b>
                    <span className={base.mono}>Made for you</span>
                  </div>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        {kind.columns.map((column) => (
                          <th key={column} scope="col">
                            <span>{column}</span>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {kind.rows.map((row) => (
                        <tr key={row[0]}>
                          {row.map((cell, column) => (
                            <td key={kind.columns[column]}>
                              <span>{cell}</span>
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
