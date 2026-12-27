"use client";

import { useId, type FormEvent, type ReactNode, type RefObject } from "react";
import { Collapse } from "@/components/exomem/Transitions";
import { failureCopy, startCopy } from "./copy";
import styles from "./EmailField.module.css";
import { EmailCheckWords, nod, useEmailCheck } from "./use-email-check";

/** The email form of a sign-in: the field with the landing's check of an address, and its button. */
export function EmailField({
  form,
  value,
  onChange,
  onSubmit,
  refused,
  autoComplete,
  challenge,
  children,
}: {
  form: RefObject<HTMLFormElement | null>;
  value: string;
  onChange: (value: string) => void;
  /** The address is good, or the person sent it a second time as it is. */
  onSubmit: () => void;
  /** The server refused this address. */
  refused: boolean;
  autoComplete: string;
  /** Cloudflare's check, which takes room only when it asks for a click. */
  challenge: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const lineId = useId();
  const check = useEmailCheck(onChange);
  const { line } = check;
  const said = refused || line.on;
  const field = () => form.current!.querySelector("input")!;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const answer = check.submit(value, event.timeStamp);
    if (answer === "hold") return;
    const unknownToBrowser = answer === "send" && !field().checkValidity();
    if (unknownToBrowser) check.refuse();
    if (answer === "refuse" || unknownToBrowser) {
      nod(event.currentTarget, styles.refused);
      field().focus();
      return;
    }
    onSubmit();
  }

  return (
    <form ref={form} className={`${styles.form} ph-no-capture`} onSubmit={submit} noValidate>
      <label htmlFor={id}>{startCopy.emailLabel}</label>
      <input
        id={id}
        type="email"
        name="email"
        autoComplete={autoComplete}
        inputMode="email"
        placeholder="you@example.com"
        required
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          check.check(event.target.value);
        }}
        aria-invalid={refused || check.wrong || undefined}
        aria-describedby={said ? lineId : undefined}
      />
      <Collapse open={said} className={styles.line}>
        <p id={lineId} data-step-status={said || undefined}>
          {refused ? (
            failureCopy.invalidEmail
          ) : (
            <EmailCheckWords
              line={line}
              onTake={() => {
                check.take();
                field().focus();
              }}
            />
          )}
        </p>
      </Collapse>
      {challenge}
      <div className={styles.submit}>{children}</div>
    </form>
  );
}
