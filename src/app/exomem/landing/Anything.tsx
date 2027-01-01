"use client";

import { useRef, useState } from "react";
import { useDrawing, usePointField } from "@/components/exomem/point-field/PointFieldProvider";
import { shape } from "@/components/exomem/point-field/drawings/shape";
import base from "./base.module.css";
import styles from "./Anything.module.css";
import { centreInRow } from "./centre-in-row";
import { Person } from "./said";
import { KINDS, ownKind } from "./story";
import { usePictureSwipe } from "./use-picture-swipe";
import { useTour } from "./use-tour";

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
  const stop = useTour(choose, { share: 0.6, count: KINDS.length, everyMs: EACH_MS, show });
  const swipe = usePictureSwipe(drawingRef, {
    started: stop,
    turn: (direction) => show(((own.trim() ? 0 : index) + direction + KINDS.length) % KINDS.length),
  });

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
            <div ref={picture} className={styles.picture} {...swipe} />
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
