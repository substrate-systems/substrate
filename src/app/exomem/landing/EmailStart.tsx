"use client";

import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from "react";
import { useRouter } from "next/navigation";
import { flushSync } from "react-dom";
import { switchAnalyticsOff } from "@/lib/analytics";
import { productHref } from "@/lib/exomem/product-href";
import { handOverAddress } from "../_journey/start-handover";
import { botCheck } from "../_journey/turnstile";
import { EmailCheckWords, nod, useEmailCheck } from "../_journey/use-email-check";
import base from "./base.module.css";
import styles from "./EmailStart.module.css";
import { EntryLink, OneLabel, useLandingAccount } from "./LandingSession";

const START = "Start with your email";
const HOME = "Go to Home";
const OPEN = "Open Evermatter";
const SIGN_IN = productHref("/exomem/sign-in");
/** The width the field opens to, where there is room. */
const FIELD_WIDTH = 400;
/** The width animation, after which the button is free to size itself again. */
const SETTLED_MS = 480;
/** A press this soon after the last one belongs to it: a double click, or a key that is held down. */
const ONE_PRESS_MS = 1_000;

/**
 * "Start with your email": the button opens into the field. The address goes to the sign-in page
 * through this tab's storage, and that page sends the code (_journey/start-handover.ts). For a
 * visitor who is signed in, and while that is not known, it is a plain link, as it is without
 * JavaScript.
 */
export function EmailStart() {
  const authenticated = useLandingAccount();
  const router = useRouter();
  const pressed = useRef(-Infinity);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const closedWidth = useRef(0);
  const settle = useRef(0);
  const email = useEmailCheck((address) => (input.current!.value = address));
  const { line, wrong } = email;
  const lineId = useId();
  // A session read that is under way must not close the field under the person's hands.
  const shown = open && authenticated !== true;

  useEffect(() => (shown ? botCheck.use() : undefined), [shown]);

  const forgetLine = useEffectEvent(() => email.forget());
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
    };
  }, []);

  function takeSuggestion() {
    email.take();
    input.current!.focus();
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
    email.forget();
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
    const answer = email.submit(field.value, event.timeStamp);
    if (answer === "refuse") {
      nod(event.currentTarget, styles.refused);
      field.focus();
    }
    if (answer !== "send") return;
    // No analytics from here on: before the address goes anywhere.
    switchAnalyticsOff();
    handOverAddress(field.value);
    // No longer than that: the page can stay after all, when another link is pressed or the person
    // comes back to it.
    const again = event.timeStamp - pressed.current < ONE_PRESS_MS;
    pressed.current = event.timeStamp;
    if (!again) router.push(SIGN_IN);
  }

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
      {/* Once the field is open, the step after it is fetched while the address is typed. */}
      <EntryLink soon={shown} className={styles.button} onClick={openField}>
        <OneLabel labels={[START, HOME, OPEN]} label={label} />
      </EntryLink>
      <form
        className={`${styles.form} ph-no-capture`}
        action={SIGN_IN}
        onSubmit={submit}
        noValidate
      >
        {/* Without a name, so that a browser that submits the form itself puts no address in the URL. */}
        <input
          ref={input}
          // Nothing of Cloudflare's loads for a visitor who leaves the field alone.
          onFocus={() => botCheck.prepare()}
          onChange={(event) => email.check(event.target.value)}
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
            <EmailCheckWords line={line} onTake={takeSuggestion} />
          </span>
        </p>
      </form>
    </span>
  );
}
