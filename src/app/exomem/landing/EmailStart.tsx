"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { productHref } from "@/lib/exomem/product-href";
import { emailCheckCopy } from "../_journey/copy";
import { checkEmail, submitEmail } from "../_journey/email-check";
import { handOverAddress } from "../_journey/start-handover";
import base from "./base.module.css";
import styles from "./EmailStart.module.css";
import { OneLabel, useLandingAccount } from "./LandingSession";

const START = "Start with your email";
const HOME = "Go to Home";
const OPEN = "Open Evermatter";
/** The width the field opens to, where there is room. */
const FIELD_WIDTH = 400;
/** The width animation, after which the button is free to size itself again. */
const SETTLED_MS = 480;
/** How long the typing rests before the line under the field speaks up. */
const PAUSE_MS = 450;
/** A second press this soon after a suggestion comes before anyone could read it. */
const READ_MS = 500;

/** The line under the field. It keeps its words while it fades, so `on` says whether it counts. */
type Line = { on: boolean; wrong?: string; suggestion?: string };
const NO_LINE: Line = { on: false };

/**
 * "Start with your email": the button opens into the field. The address goes to the sign-in page
 * through this tab's storage, and that page sends the code (_journey/start-handover.ts). For a
 * visitor who is signed in, and while that is not known, it is a plain link, as it is without
 * JavaScript.
 */
export function EmailStart() {
  const { authenticated, href } = useLandingAccount();
  const [open, setOpen] = useState(false);
  const [line, setLine] = useState(NO_LINE);
  const box = useRef<HTMLSpanElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const closedWidth = useRef(0);
  const settle = useRef(0);
  const pause = useRef(0);
  const held = useRef<string>(undefined);
  const heldAt = useRef(0);
  const lineId = useId();
  // A session read that is under way must not close the field under the person's hands.
  const shown = open && authenticated !== true;

  useEffect(() => {
    // Some browsers fill a field again after Back or a reload.
    if (input.current) input.current.value = "";
    // Back from the sign-in page can show this page as it was left, with the address in its field.
    const cameBack = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      if (input.current) input.current.value = "";
      if (box.current) box.current.style.width = "";
      setOpen(false);
      forgetLine();
    };
    window.addEventListener("pageshow", cameBack);
    return () => {
      window.removeEventListener("pageshow", cameBack);
      window.clearTimeout(settle.current);
      window.clearTimeout(pause.current);
    };
  }, []);

  function forgetLine() {
    window.clearTimeout(pause.current);
    held.current = undefined;
    setLine(NO_LINE);
  }

  /** Good news and a change of what is wrong show at once; what is new waits for a pause. */
  function check(now: boolean) {
    window.clearTimeout(pause.current);
    const typed = input.current!.value;
    const result = checkEmail(typed);
    const wrong = !result.ok && (now || typed.trim()) ? result.message : undefined;
    const suggestion = result.ok ? result.suggestion : undefined;
    const show = () => setLine({ on: true, wrong, suggestion });
    if (!wrong && !suggestion) return setLine((before) => ({ ...before, on: false }));
    if (now || (wrong && line.on && line.wrong)) return show();
    if (suggestion !== line.suggestion) setLine((before) => ({ ...before, on: false }));
    pause.current = window.setTimeout(show, PAUSE_MS);
  }

  function takeSuggestion() {
    input.current!.value = line.suggestion!;
    input.current!.focus();
    check(true);
  }

  function openField(event: MouseEvent) {
    const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
    if (authenticated !== false || modified || event.button) return;
    event.preventDefault();
    const element = box.current!;
    window.clearTimeout(settle.current);
    const from = element.offsetWidth;
    const room = element.parentElement!.clientWidth;
    closedWidth.current = from;
    element.style.width = `${from}px`;
    void element.offsetWidth;
    element.style.width = `${Math.max(from, Math.min(FIELD_WIDTH, room))}px`;
    // In the same turn as the tap: a phone shows its keyboard for nothing later.
    flushSync(() => setOpen(true));
    input.current?.focus({ preventScroll: true });
  }

  function close() {
    setOpen(false);
    forgetLine();
    const element = box.current;
    if (!element) return;
    element.style.width = `${closedWidth.current}px`;
    window.clearTimeout(settle.current);
    settle.current = window.setTimeout(() => (element.style.width = ""), SETTLED_MS);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = input.current!;
    field.value = field.value.trim();
    check(true);
    const tooSoon = event.timeStamp - heldAt.current < READ_MS;
    const answer = submitEmail(field.value, tooSoon ? undefined : held.current);
    if (answer === "refuse") {
      nod(event.currentTarget);
      field.focus();
      return;
    }
    if (answer === "hold") {
      held.current = field.value;
      heldAt.current = event.timeStamp;
      return;
    }
    handOverAddress(field.value);
    // A whole page load: the sign-in page would reload itself to leave the analytics of this page
    // behind (privacy-safe-analytics.tsx), and could then ask for a second email.
    window.location.assign(productHref("/exomem/sign-in"));
  }

  const wrong = line.on && line.wrong !== undefined;
  const label = authenticated === true ? HOME : authenticated === false ? START : OPEN;
  return (
    <span
      ref={box}
      className={`${styles.start} ${shown ? styles.open : ""}`}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        // Another window has the focus, for example to copy the address from.
        if (event.currentTarget.contains(document.activeElement)) return;
        if (open && !input.current?.value.trim()) close();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        if (input.current) input.current.value = "";
        flushSync(close);
        box.current?.querySelector("a")?.focus();
      }}
    >
      <a href={href} className={styles.button} onClick={openField}>
        <OneLabel labels={[START, HOME, OPEN]} label={label} />
      </a>
      <form
        className={`${styles.form} ph-no-capture`}
        action={productHref("/exomem/sign-in")}
        onSubmit={submit}
        noValidate
      >
        {/* Without a name, so that a browser that submits the form itself puts no address in the URL. */}
        <input
          ref={input}
          onChange={() => check(false)}
          type="email"
          required
          autoComplete="email"
          placeholder="you@example.com"
          aria-label="Your email"
          aria-invalid={wrong || undefined}
          aria-describedby={line.on ? lineId : undefined}
        />
        <button className={base.iconButton} aria-label="Email me a code">
          <svg viewBox="0 0 22 22" aria-hidden="true">
            <path d="M4.5 11h13M12 5.5l5.5 5.5-5.5 5.5" />
          </svg>
        </button>
        {/* Inside the form: it can show the address, which no analytics may capture. */}
        <p id={lineId} role="status" className={styles.line}>
          <span className={line.on ? styles.on : undefined} inert={!line.on}>
            {line.wrong}
            {line.suggestion && (
              <>
                {emailCheckCopy.didYouMean}{" "}
                <button
                  type="button"
                  // The field keeps the focus, and a phone its keyboard.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={takeSuggestion}
                >
                  {line.suggestion}
                </button>
              </>
            )}
          </span>
        </p>
      </form>
    </span>
  );
}

/** Shakes the field once more each time it refuses; a class alone would play only the first time. */
function nod(form: HTMLFormElement) {
  form.classList.remove(styles.refused);
  void form.offsetWidth;
  form.classList.add(styles.refused);
}
