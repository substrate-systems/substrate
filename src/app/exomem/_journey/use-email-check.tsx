"use client";

import { useEffect, useRef, useState } from "react";
import { emailCheckCopy, failureCopy } from "./copy";
import { checkEmail, submitEmail } from "./email-check";

/** How long the typing rests before the line under the field speaks up. */
const PAUSE_MS = 450;
/** A second press this soon after a suggestion comes before anyone could read it. */
const READ_MS = 500;

/** The line under the field. It keeps its words while it fades, so `on` says whether it counts. */
type Line = { on: boolean; wrong?: string; suggestion?: string };
const NO_LINE: Line = { on: false };

/** What an email field says while the person types, and what a submit of it does. */
export function useEmailCheck(write: (email: string) => void) {
  const [line, setLine] = useState(NO_LINE);
  const pause = useRef(0);
  const held = useRef<string>(undefined);
  const heldAt = useRef(0);
  useEffect(() => () => window.clearTimeout(pause.current), []);

  /** Good news and a change of what is wrong show at once; what is new waits for a pause. */
  function check(typed: string, now = false) {
    window.clearTimeout(pause.current);
    const result = checkEmail(typed);
    const wrong = !result.ok && (now || typed.trim()) ? result.message : undefined;
    const suggestion = result.ok ? result.suggestion : undefined;
    const show = () => setLine({ on: true, wrong, suggestion });
    if (!wrong && !suggestion) return setLine((before) => ({ ...before, on: false }));
    if (now || (wrong && line.on && line.wrong)) return show();
    if (suggestion !== line.suggestion) setLine((before) => ({ ...before, on: false }));
    pause.current = window.setTimeout(show, PAUSE_MS);
  }

  return {
    line,
    wrong: line.on && line.wrong !== undefined,
    check,
    forget() {
      window.clearTimeout(pause.current);
      held.current = undefined;
      setLine(NO_LINE);
    },
    take() {
      const suggestion = line.suggestion!;
      write(suggestion);
      check(suggestion, true);
    },
    /** The browser itself refuses an address that this check takes. */
    refuse() {
      window.clearTimeout(pause.current);
      setLine({ on: true, wrong: failureCopy.invalidEmail });
    },
    /** `at` is the time stamp of the submit event. */
    submit(typed: string, at: number) {
      check(typed, true);
      const tooSoon = at - heldAt.current < READ_MS;
      const answer = submitEmail(typed, tooSoon ? undefined : held.current);
      if (answer === "hold") {
        held.current = typed;
        heldAt.current = at;
      }
      return answer;
    },
  };
}

/** The words of the line: what is wrong, or the address that was probably meant, as a button. */
export function EmailCheckWords({ line, onTake }: { line: Line; onTake: () => void }) {
  return (
    <>
      {line.wrong}
      {line.suggestion && (
        <>
          {emailCheckCopy.didYouMean}{" "}
          <button
            type="button"
            // The field keeps the focus, and a phone its keyboard.
            onMouseDown={(event) => event.preventDefault()}
            onClick={onTake}
          >
            {line.suggestion}
          </button>
        </>
      )}
    </>
  );
}

/** Shakes the field once more each time it refuses; a class alone would play only the first time. */
export function nod(field: HTMLElement, className: string) {
  field.classList.remove(className);
  void field.offsetWidth;
  field.classList.add(className);
}
