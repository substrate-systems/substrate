"use client";

import { useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/exomem/Button";
import { TextArea } from "@/components/exomem/TextField";
import { homePasteInputIssue, HomePasteOutcome } from "@/lib/exomem/cloud-home-paste-contract";
import { HostedBrowserError, postPrivateJson } from "@/lib/exomem-hosted/hosted-browser";
import styles from "./home-storage.module.css";

const INPUT_MESSAGES = {
  empty: "Paste some text to save it.",
  too_large: "This paste exceeds 16 KiB. Add it as a file.",
  markup: "Remove web addresses and HTML before saving.",
  invalid: "Paste valid text to continue.",
};
const UNCONFIRMED = "Save unconfirmed. Keep a copy of this text.";

export function useHomePaste(csrfToken: string, available: boolean) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{
    text: string;
    error?: boolean;
    warnings?: string[];
    warningCount?: number;
  } | null>(null);
  const saving = useRef(false);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || saving.current) return;
    const issue = homePasteInputIssue(text);
    if (issue) {
      setMessage({ text: INPUT_MESSAGES[issue], error: true });
      return;
    }
    saving.current = true;
    setPending(true);
    setMessage(null);
    try {
      const value = await postPrivateJson("/api/exomem/cloud/home/paste", { text }, "POST", {
        csrfToken,
        signal: AbortSignal.timeout(8_000),
      });
      const result = HomePasteOutcome.safeParse(value);
      if (!result.success || result.data.state === "unknown") {
        setMessage({ text: UNCONFIRMED, error: true });
      } else if (result.data.state === "unavailable") {
        setMessage({ text: "Saving is unavailable. Check your vault status.", error: true });
      } else {
        const saved = result.data.state === "saved" ? "Text saved." : "Text already saved.";
        setMessage({
          text: saved,
          warnings: result.data.warnings,
          warningCount: result.data.warningCount,
        });
        setText("");
      }
    } catch (error) {
      const failure = error instanceof HostedBrowserError ? error : null;
      const text =
        failure?.status === 429
          ? "Too many saves. Wait a minute and try again."
          : failure?.status === 401 || failure?.code === "CSRF_REJECTED"
            ? "Sign in again to save text."
            : failure?.code === "HOME_PASTE_MARKUP_UNSUPPORTED"
              ? INPUT_MESSAGES.markup
              : UNCONFIRMED;
      setMessage({ text, error: true });
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  function edit(value: string) {
    setText(value);
    setMessage(null);
  }

  return { text, pending, message, save, edit, available };
}

export function HomePasteForm({ paste }: { paste: ReturnType<typeof useHomePaste> }) {
  return (
    <form className={styles.content} onSubmit={(event) => void paste.save(event)}>
      <TextArea
        label="Paste text"
        rows={3}
        value={paste.text}
        readOnly={paste.pending}
        onChange={(event) => paste.edit(event.currentTarget.value)}
      />
      <details className={styles.text}>
        <summary>Text format</summary>
        <p>Text may be reformatted or redacted. Add a file to keep exact bytes.</p>
      </details>
      <Button
        type="submit"
        size="dialog"
        working={paste.pending}
        disabled={!paste.text || !paste.available}
      >
        {paste.pending ? "Saving text…" : "Save text"}
      </Button>
      {!paste.available && !paste.pending && (
        <p className={styles.text} role="status">
          Saving is unavailable.
        </p>
      )}
      {paste.message && (
        <p className={styles.text} role={paste.message.error ? "alert" : "status"}>
          {paste.message.text}
        </p>
      )}
      {paste.message && Boolean(paste.message.warningCount) && (
        <details className={styles.text}>
          <summary>Save warnings ({paste.message.warningCount})</summary>
          <ul>
            {paste.message.warnings?.map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
            {(paste.message.warningCount ?? 0) > (paste.message.warnings?.length ?? 0) && (
              <li>Other warning details are unavailable.</li>
            )}
          </ul>
        </details>
      )}
    </form>
  );
}
