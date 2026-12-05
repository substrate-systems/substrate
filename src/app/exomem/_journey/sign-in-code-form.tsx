"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/exomem/Button";
import { TextField } from "@/components/exomem/TextField";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
import { codeCopy, failureCopy } from "./copy";
import styles from "./journey.module.css";

/**
 * Signs this window in with the code from the sign-in email: an app's own browser window cannot
 * open the emailed link, so the code is how that window finishes. POST
 * /api/exomem/access/magic-link/code answers one refusal for every cause, and the page shows its
 * words. The form nonce, when the page has one, ties the destination to this window's own app request.
 */
export function SignInCodeForm({ formNonce }: { formNonce?: string }) {
  const [code, setCode] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking) return;
    const digits = normalizeSignInCode(code);
    if (!digits) {
      setError(codeCopy.invalid);
      return;
    }
    setChecking(true);
    setError(null);
    let destination: string | null = null;
    let refusal = failureCopy.generic;
    try {
      const response = await fetch("/api/exomem/access/magic-link/code", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: digits, ...(formNonce ? { formNonce } : {}) }),
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await response.json().catch(() => null)) as {
        destination?: unknown;
        status?: unknown;
        message?: unknown;
      } | null;
      if (response.ok && typeof body?.destination === "string") destination = body.destination;
      else if (body?.status === "code_refused" && typeof body.message === "string")
        refusal = body.message;
    } catch {
      /* The generic failure stands: a network error says nothing about the code. */
    }
    // Only a path on this site: the server names it, but a page must never leave the site on a response alone.
    if (destination?.startsWith("/exomem/")) {
      window.location.replace(destination);
      return;
    }
    setError(refusal);
    setChecking(false);
  }

  return (
    <form className={styles.form} onSubmit={submit} noValidate>
      <TextField
        surface="page"
        label={codeCopy.label}
        name="code"
        autoComplete="one-time-code"
        inputMode="numeric"
        spellCheck={false}
        maxLength={16}
        code
        value={code}
        onChange={(event) => {
          setCode(event.target.value);
          setError(null);
        }}
        error={error ?? undefined}
      />
      <div className={styles.actions}>
        <Button variant="ghost" size="page" type="submit" working={checking}>
          {checking ? codeCopy.working : codeCopy.submit}
        </Button>
      </div>
    </form>
  );
}
