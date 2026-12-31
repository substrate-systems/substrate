"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import base from "./base.module.css";
import styles from "./CopyLine.module.css";

const SAYS_MS = 1600;

/** One line to copy, under a label when the page has more than one. */
export function CopyLine({
  label,
  text,
  what = text,
  children = text,
}: {
  label?: string;
  text: string;
  /** What the button says it copies, where the text itself must not stand in the page's code. */
  what?: string;
  /** How the text shows, when it may wrap at certain places. */
  children?: ReactNode;
}) {
  const [state, setState] = useState<"Copy" | "Copied" | "Select it">("Copy");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  async function copy() {
    let said: "Copied" | "Select it" = "Copied";
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Refused, or no clipboard: one tap on the text selects all of it.
      said = "Select it";
    }
    setState(said);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("Copy"), SAYS_MS);
  }

  return (
    <div className={styles.item}>
      {label && <p className={`${base.mono} ${styles.label}`}>{label}</p>}
      <button
        type="button"
        className={styles.copy}
        data-line=""
        aria-label={`Copy ${what}`}
        data-done={state === "Copied" ? "" : undefined}
        onClick={copy}
      >
        <code>{children}</code>
        <span className={styles.state} aria-live="polite">
          <svg viewBox="0 0 18 18" aria-hidden="true">
            <rect x="6" y="6" width="9" height="9" rx="2" />
            <path d="M12 6V4.5A1.5 1.5 0 0 0 10.5 3h-6A1.5 1.5 0 0 0 3 4.5v6A1.5 1.5 0 0 0 4.5 12H6" />
          </svg>
          {state}
        </span>
      </button>
    </div>
  );
}
