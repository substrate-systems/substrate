"use client";

import { useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/exomem/Button";
import { TextArea } from "@/components/exomem/TextField";
import {
  HOME_PASTE_MAX_BYTES,
  homePasteInputIssue,
  HomePasteOutcome,
} from "@/lib/exomem/cloud-home-paste-contract";
import {
  csrfCookie,
  HostedBrowserError,
  postPrivateJson,
} from "@/lib/exomem-hosted/hosted-browser";
import styles from "./home-storage.module.css";

const INPUT_MESSAGES = {
  empty: "Paste some text to save it.",
  too_large: `This paste exceeds ${HOME_PASTE_MAX_BYTES / 1024} KiB. Add it as a file.`,
  markup: "Remove web addresses and HTML before saving.",
  invalid: "Paste valid text to continue.",
};
const UNCONFIRMED = "Save unconfirmed. Keep a copy of this text.";

type PasteDraft = {
  session: string | null;
  text: string;
  pending: boolean;
  message: {
    text: string;
    error?: boolean;
    warnings?: string[];
    warningCount?: number;
  } | null;
};

function emptyDraft(session: string | null): PasteDraft {
  return { session, text: "", pending: false, message: null };
}

export function useHomePaste(session: string | null, available: boolean) {
  const [held, setHeld] = useState(() => emptyDraft(session));
  const draft = held.session === session ? held : emptyDraft(session);
  if (held !== draft) setHeld(draft);
  const saving = useRef(new Set<string>());
  const { text, pending, message } = draft;

  function update(change: Partial<Omit<PasteDraft, "session">>) {
    const installed = csrfCookie();
    setHeld((current) => {
      if (current.session !== session) return current;
      return installed === session ? { ...current, ...change } : emptyDraft(null);
    });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || !available || saving.current.has(session)) return;
    if (csrfCookie() !== session) {
      update({});
      return;
    }
    const issue = homePasteInputIssue(text);
    if (issue) {
      update({ message: { text: INPUT_MESSAGES[issue], error: true } });
      return;
    }
    saving.current.add(session);
    update({ pending: true, message: null });
    try {
      const value = await postPrivateJson("/api/evermatter/cloud/home/paste", { text }, "POST", {
        csrfToken: session,
        // Outlasts the route's 15 s save deadline, so its "unknown" answer arrives first.
        signal: AbortSignal.timeout(20_000),
      });
      const result = HomePasteOutcome.safeParse(value);
      if (!result.success || result.data.state === "unknown") {
        update({ message: { text: UNCONFIRMED, error: true } });
      } else if (result.data.state === "unavailable") {
        update({
          message: { text: "Saving is unavailable. Check your vault status.", error: true },
        });
      } else {
        const saved = result.data.state === "saved" ? "Text saved." : "Text already saved.";
        update({
          text: "",
          message: {
            text: saved,
            warnings: result.data.warnings,
            warningCount: result.data.warningCount,
          },
        });
      }
    } catch (error) {
      const failure = error instanceof HostedBrowserError ? error : null;
      // These responses come before a writer call. Other 5xx errors and transport failures
      // can occur after the call.
      const refused = failure !== null && failure.status >= 400 && failure.status < 500;
      const text =
        failure?.status === 429
          ? "Could not save. Wait a moment and try again."
          : failure?.status === 401 || failure?.code === "CSRF_REJECTED"
            ? "Not saved. Copy your text, then sign in again to save it."
            : failure?.code === "HOME_PASTE_MARKUP_UNSUPPORTED"
              ? INPUT_MESSAGES.markup
              : failure?.code === "HOME_PASTE_TOO_COMPLEX" ||
                  failure?.code === "HOME_PASTE_CHECK_UNAVAILABLE"
                ? "Could not check this text. Add it as a file."
                : refused
                  ? "Not saved. Saving text is unavailable here. Add it as a file."
                  : UNCONFIRMED;
      update({ message: { text, error: true } });
    } finally {
      saving.current.delete(session);
      update({ pending: false });
    }
  }

  function edit(value: string) {
    update({ text: value, message: null });
  }

  return {
    text,
    pending,
    message,
    save,
    edit,
    available,
    hasDraft: pending || Boolean(text) || Boolean(message),
  };
}

export type HomePaste = ReturnType<typeof useHomePaste>;

export function HomePasteForm({ paste }: { paste: HomePaste }) {
  const { warnings = [], warningCount = 0 } = paste.message ?? {};
  const missingWarnings = warningCount - warnings.length;
  const warningLabel = `Save warnings (${warningCount}${missingWarnings > 0 ? `, ${missingWarnings} unavailable` : ""})`;

  return (
    <form className={styles.content} onSubmit={(event) => void paste.save(event)}>
      <TextArea
        label="Paste text"
        rows={5}
        value={paste.text}
        readOnly={paste.pending}
        onChange={(event) => paste.edit(event.currentTarget.value)}
      />
      <div>
        <Button
          type="submit"
          variant="primary"
          size="row"
          working={paste.pending}
          disabled={!paste.text || !paste.available}
        >
          {paste.pending ? "Saving text…" : "Save text"}
        </Button>
      </div>
      <details className={styles.aside}>
        <summary>Text format</summary>
        <p>Text may be reformatted or redacted. Add a file to keep exact bytes.</p>
      </details>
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
      {warningCount > 0 &&
        (warnings.length === 0 ? (
          <p className={styles.text}>{warningLabel}</p>
        ) : (
          <details className={styles.text}>
            <summary>{warningLabel}</summary>
            <ul>
              {warnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          </details>
        ))}
    </form>
  );
}
