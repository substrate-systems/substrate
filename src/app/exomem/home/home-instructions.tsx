"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/exomem/Button";
import { Modal } from "@/components/exomem/Modal";
import phone from "@/components/exomem/phone.module.css";
import { SegmentedSwitch } from "@/components/exomem/SegmentedSwitch";
import {
  INVOLVEMENT_LEVELS,
  involvementLevel,
  type InvolvementLevelKey,
} from "@/components/exomem/involvement-levels";
import { HOME_INSTRUCTIONS_ANCHOR } from "@/lib/exomem/home-anchors";
import { displayNameClaimedByApp } from "@/lib/exomem-hosted/client-platforms";
import { ASSISTANTS, fieldsFor, type Assistant } from "./assistant-instructions";
import type { HomeApp, LevelContext } from "./home-api";
import { count } from "./home-format";
import type { LevelsView } from "./home-view";
import styles from "./home.module.css";

const COPIED_MS = 1800;

const LEVEL_OPTIONS = INVOLVEMENT_LEVELS.map(({ key, label }) => ({ value: key, label }));

/** An app this page has no guide for: its text has no limit that we know of. */
export function anyAssistant(name: string, context: LevelContext): Assistant {
  return { id: "other", name, context, where: ["Its custom instructions"] };
}

const PLATFORM_ASSISTANT: Record<string, string> = { claude: "claude-ai", openai: "chatgpt" };

/** Whose guide a connected app gets. Its name decides only between texts that it can read anyway. */
export function assistantOf(app: HomeApp): Assistant {
  const named = ASSISTANTS.filter((assistant) =>
    app.displayName.toLowerCase().startsWith(assistant.name.toLowerCase())
  ).sort((a, b) => b.name.length - a.name.length)[0];
  const known =
    app.kind === "local"
      ? named
      : (ASSISTANTS.find(({ id }) => id === PLATFORM_ASSISTANT[app.platform ?? ""]) ?? named);
  return known
    ? { ...known, name: app.displayName, context: app.context }
    : anyAssistant(app.displayName, app.context);
}

/**
 * The assistant that a connected app is, for a claim that Home itself makes ("Connected"): null
 * for a web app that names itself, and Claude or ChatGPT only for the platform we verified.
 */
export function connectedAssistant(app: HomeApp): string | null {
  const { id } = assistantOf(app);
  const verified = PLATFORM_ASSISTANT[app.platform ?? ""] === id;
  if (verified) return id;
  const named = app.kind === "local" || !displayNameClaimedByApp(app.displayNameSource);
  return named && !Object.values(PLATFORM_ASSISTANT).includes(id) ? id : null;
}

function savedLevel(levels: LevelsView, context: LevelContext): InvolvementLevelKey | null {
  return levels.state === "live"
    ? (levels.rows.find((row) => row.context === context)?.level ?? null)
    : null;
}

function place(assistant: Assistant, fields = 1) {
  if (assistant.file) return assistant.file;
  const where = assistant.where ?? [];
  // With more than one paste, the guide's field label names only the first field.
  return (fields > 1 ? where.slice(0, -1) : where).join(" › ");
}

/** "Copied" only once the clipboard took the text; a refusal keeps "Copy". */
function useCopy() {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = (value: string, onTaken?: () => void) => {
    navigator.clipboard?.writeText(value).then(
      () => {
        setCopied(true);
        onTaken?.();
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
      },
      () => undefined
    );
  };
  return { copied, copy };
}

/** One text to copy, as a line. */
export function CopyLine({ text, value, label }: { text: string; value: string; label: string }) {
  const { copied, copy } = useCopy();
  return (
    <div className={styles.copyLine}>
      <span className={styles.copyText}>{text}</span>
      <button
        type="button"
        className={`${styles.copyButton} ${phone.hitArea}`}
        onClick={() => copy(value)}
        aria-label={copied ? `Copied: ${label}` : `Copy ${label}`}
        aria-live="polite"
      >
        <span className={styles.copyLabel}>
          <span aria-hidden="true" className={styles.copyReserve}>
            Copied
          </span>
          <span>{copied ? "Copied" : "Copy"}</span>
        </span>
      </button>
    </div>
  );
}

/** The copy that a step asks for, as its main button. */
export function CopyButton({ value, children }: { value: string; children: string }) {
  const { copied, copy } = useCopy();
  return (
    <div>
      <Button variant="primary" size="row" onClick={() => copy(value)} aria-live="polite">
        <span className={styles.copyLabel}>
          <span aria-hidden="true" className={styles.copyReserve}>
            {children}
          </span>
          <span>{copied ? "Copied" : children}</span>
        </span>
      </Button>
    </div>
  );
}

/**
 * The text an assistant takes, one copy for each field it has. While no level can be read the
 * person picks which level's text to copy.
 */
export function InstructionTexts({
  assistant,
  levels,
  unfolded = false,
}: {
  assistant: Assistant;
  levels: LevelsView;
  /** The pane that "Read" opens shows the text at once. */
  unfolded?: boolean;
}) {
  const [picked, setPicked] = useState<InvolvementLevelKey | null>(null);
  const [showFull, setShowFull] = useState(unfolded);
  const level = savedLevel(levels, assistant.context) ?? picked;
  const fields = level ? fieldsFor(assistant, level) : [];
  return (
    <div className={styles.instructionCopies}>
      <span className={styles.rowMeta}>Paste in · {place(assistant, fields.length)}</span>
      {levels.state !== "live" && levels.state !== "loading" && (
        <>
          <span className={styles.rowMeta}>Pick a level to copy its text.</span>
          <SegmentedSwitch
            size="row"
            label="Level of the instructions to copy"
            options={LEVEL_OPTIONS}
            value={picked}
            onChange={setPicked}
          />
        </>
      )}
      {level && (
        <>
          {fields.map((field, index) => (
            <CopyLine
              key={index}
              text={
                fields.length > 1
                  ? `Field ${index + 1} of ${fields.length} · ${count(field.length)} characters`
                  : `${involvementLevel(level).label} instructions · ${count(field.length)} characters`
              }
              value={field}
              label={
                fields.length > 1
                  ? `field ${index + 1} of the ${assistant.name} instructions`
                  : `the ${assistant.name} instructions`
              }
            />
          ))}
          {!unfolded && (
            <button
              type="button"
              className={`${styles.textToggle} ${phone.hitArea}`}
              aria-expanded={showFull}
              onClick={() => setShowFull(!showFull)}
            >
              {showFull ? "Hide the full text" : "Read the full text"}
            </button>
          )}
          {showFull && <pre className={styles.fullText}>{fields.join("\n\n")}</pre>}
        </>
      )}
    </div>
  );
}

/** The instructions of one connected app: where they go, their text to read, and a copy. */
export function InstructionsRow({ app, levels }: { app: HomeApp; levels: LevelsView }) {
  const [reading, setReading] = useState(false);
  const [next, setNext] = useState(0);
  const { copied, copy } = useCopy();
  const assistant = assistantOf(app);
  const level = savedLevel(levels, app.context);
  const fields = level ? fieldsFor(assistant, level) : [];
  // One press for each field, in the order the app asks for them.
  const field = next % Math.max(1, fields.length);
  const label = fields.length > 1 ? `Copy ${field + 1} of ${fields.length}` : "Copy";
  return (
    <div className={`${styles.row} ${styles.rowWraps}`} id={HOME_INSTRUCTIONS_ANCHOR}>
      <span className={styles.rowText}>
        <span className={styles.rowTitle}>Instructions</span>
        <span className={styles.rowMeta}>{place(assistant, fields.length)}</span>
      </span>
      <span className={styles.rowActions}>
        <Button
          size="row"
          variant="ghost"
          aria-label={`Read the ${app.displayName} instructions`}
          aria-haspopup="dialog"
          onClick={() => setReading(true)}
        >
          Read
        </Button>
        {fields.length > 0 && (
          <Button
            size="row"
            aria-label={
              copied
                ? `Copied: the ${app.displayName} instructions`
                : fields.length > 1
                  ? `${label}: the ${app.displayName} instructions`
                  : `Copy the ${app.displayName} instructions`
            }
            aria-live="polite"
            onClick={() => copy(fields[field], () => setNext(field + 1))}
          >
            <span className={styles.copyLabel}>
              <span aria-hidden="true" className={styles.copyReserve}>
                {fields.length > 1 ? label : "Copied"}
              </span>
              <span>{copied ? "Copied" : label}</span>
            </span>
          </Button>
        )}
      </span>
      {reading && (
        <Modal
          open
          onClose={() => setReading(false)}
          title={`${app.displayName} instructions`}
          placement="side"
        >
          <InstructionTexts assistant={assistant} levels={levels} unfolded />
        </Modal>
      )}
    </div>
  );
}
