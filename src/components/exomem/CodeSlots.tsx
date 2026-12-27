"use client";

import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import styles from "./CodeSlots.module.css";

type CodeSlotsProps = {
  /** The field's accessible name. The slots draw no label of their own. */
  label: string;
  /** The digits typed so far, at most `length`. */
  value: string;
  onChange: (digits: string) => void;
  /** Called once each time the last slot fills, by typing, paste or autofill. */
  onComplete: (digits: string) => void;
  length?: number;
  /**
   * idle: waiting for digits · checking: the code is with the server · refused: the last code
   * did not work · spent: no code can work in this window any more.
   */
  state?: "idle" | "checking" | "refused" | "spent";
  /** The id of the line that says what happened, read with the field. */
  describedBy?: string;
  /** The field takes the focus when its flow step opens (JourneyPage's `data-step-focus`). */
  stepFocus?: boolean;
  name?: string;
  /** step: as wide as a flow page's column · panel (the default): inside a card. */
  size?: "step" | "panel";
};

/**
 * A one-time code drawn as slots. Under the slots there is one real text input, so paste, the
 * phone keyboards' one-time-code suggestion and screen readers all meet a single field; the
 * slots only draw its value. (A row of six inputs breaks autofill and reads as six fields.)
 */
export function CodeSlots({
  label,
  value,
  onChange,
  onComplete,
  length = 6,
  state = "idle",
  describedBy,
  stepFocus = false,
  name = "code",
  size = "panel",
}: CodeSlotsProps) {
  const input = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const locked = state === "checking" || state === "spent";

  // The caret always sits after the last digit: the slots cannot draw a caret in the middle.
  const keepCaretAtEnd = () => {
    const field = input.current;
    if (field && document.activeElement === field) {
      field.setSelectionRange(field.value.length, field.value.length);
    }
  };
  useEffect(keepCaretAtEnd, [value]);
  useEffect(() => {
    // The page clears a refused code; the cursor goes back to the first slot for the next try.
    if (state === "refused") input.current?.focus({ preventScroll: true });
  }, [state]);

  function take(raw: string) {
    // Digits only, the shape a one-time code has: pasted "418 290" or "418-290" keeps its six digits.
    const digits = raw.replace(/[^0-9]/g, "").slice(0, length);
    if (digits === value) return;
    onChange(digits);
    if (digits.length === length) onComplete(digits);
  }

  const active = focused && !locked ? Math.min(value.length, length - 1) : -1;
  const slots = Array.from({ length }, (_, index) => {
    const digit = value[index] ?? "";
    const classes = [
      styles.slot,
      digit && styles.filled,
      index === active && styles.active,
      index === length / 2 && styles.split,
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <span key={index} className={classes}>
        {digit}
        {index === active && !digit ? <span className={styles.caret} /> : null}
      </span>
    );
  });

  return (
    <div
      className={size === "step" ? `${styles.slots} ${styles.wide}` : styles.slots}
      data-state={state}
    >
      <input
        ref={input}
        className={styles.input}
        type="text"
        name={name}
        aria-label={label}
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]*"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        data-step-focus={stepFocus || undefined}
        readOnly={state === "checking"}
        disabled={state === "spent"}
        aria-invalid={state === "refused" || undefined}
        aria-describedby={describedBy}
        value={value}
        onChange={(event) => take(event.target.value)}
        onPaste={(event: ClipboardEvent<HTMLInputElement>) => {
          // A paste replaces what is there: the slots hold one code, never two halves.
          event.preventDefault();
          if (!locked) take(event.clipboardData.getData("text"));
        }}
        onFocus={() => {
          setFocused(true);
          // A click places the caret after the focus event, so the move waits a frame.
          window.requestAnimationFrame(keepCaretAtEnd);
        }}
        onBlur={() => setFocused(false)}
        onSelect={keepCaretAtEnd}
      />
      <span className={styles.row} aria-hidden="true">
        {slots}
      </span>
    </div>
  );
}
