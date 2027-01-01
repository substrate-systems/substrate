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
import { ASSISTANTS, pasteFor, type Assistant } from "./assistant-instructions";
import type { HomeApp, LevelContext } from "./home-api";
import { count, list } from "./home-format";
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
 * The assistant that a connected app is, for a claim that Home itself makes ("Connected"). A web
 * app counts by the platform we verified or the name the operator gave, never by its own name or
 * address. An app on this computer names itself, so it counts as a coding agent only.
 */
export function connectedAssistant(app: HomeApp): string | null {
  const { id } = assistantOf(app);
  if (PLATFORM_ASSISTANT[app.platform ?? ""] === id || app.displayNameSource === "operator")
    return id;
  return app.kind === "local" && !Object.values(PLATFORM_ASSISTANT).includes(id) ? id : null;
}

function savedLevel(levels: LevelsView, context: LevelContext): InvolvementLevelKey | null {
  return levels.state === "live"
    ? (levels.rows.find((row) => row.context === context)?.level ?? null)
    : null;
}

function place(assistant: Assistant) {
  const confirm = assistant.confirm ? `, then “${assistant.confirm}”` : "";
  return `${assistant.file ?? assistant.where?.join(" › ")}${confirm}`;
}

function Toggle({
  open,
  onToggle,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      className={`${styles.textToggle} ${phone.hitArea}`}
      aria-expanded={open}
      onClick={onToggle}
    >
      {children}
    </button>
  );
}

/** "Copied" only once the clipboard took the text; a refusal keeps "Copy". */
function useCopy() {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = (value: string) => {
    navigator.clipboard?.writeText(value).then(
      () => {
        setCopied(true);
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
 * The text an assistant takes, and what only a longer field of it holds, behind a question. While no
 * level can be read the person picks which level's text to copy.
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
  const [showMore, setShowMore] = useState(false);
  const level = savedLevel(levels, assistant.context) ?? picked;
  const paste = level && pasteFor(assistant, level);
  return (
    <div className={styles.instructionCopies}>
      <span className={styles.rowMeta}>Paste in · {place(assistant)}</span>
      {assistant.onPhone && (
        <span className={styles.rowMeta}>{`On a phone · ${assistant.onPhone.join(" › ")}`}</span>
      )}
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
      {level && paste && (
        <>
          <CopyLine
            text={`${involvementLevel(level).label} instructions · ${count(paste.text.length)} characters`}
            value={paste.text}
            label={`the ${assistant.name} instructions`}
          />
          {!unfolded && (
            <Toggle open={showFull} onToggle={() => setShowFull(!showFull)}>
              {showFull ? "Hide the full text" : "Read the full text"}
            </Toggle>
          )}
          {showFull && <pre className={styles.fullText}>{paste.text}</pre>}
          {paste.more && assistant.shorterField && (
            <span className={styles.rowMeta}>
              {`On ${assistant.shorterField.plans}, this text leaves out the rules for ${list(paste.leftOut)}.`}
            </span>
          )}
          {paste.more && assistant.longerField && (
            <Toggle open={showMore} onToggle={() => setShowMore(!showMore)}>
              {`On ${assistant.name} ${assistant.longerField.plans}, add this too`}
            </Toggle>
          )}
          {paste.more && showMore && (
            <>
              <span className={styles.rowMeta}>
                Paste it below the first text, in the same place.
              </span>
              <CopyLine
                text={`More instructions · ${count(paste.more.length)} characters`}
                value={paste.more}
                label={`more ${assistant.name} instructions`}
              />
              <pre className={styles.fullText}>{paste.more}</pre>
            </>
          )}
        </>
      )}
    </div>
  );
}

/** The instructions of one connected app: where they go, their text to read, and a copy. */
export function InstructionsRow({ app, levels }: { app: HomeApp; levels: LevelsView }) {
  const [reading, setReading] = useState(false);
  const { copied, copy } = useCopy();
  const assistant = assistantOf(app);
  const level = savedLevel(levels, app.context);
  const paste = level && pasteFor(assistant, level);
  return (
    <div className={`${styles.row} ${styles.rowWraps}`} id={HOME_INSTRUCTIONS_ANCHOR}>
      <span className={styles.rowText}>
        <span className={styles.rowTitle}>Instructions</span>
        <span className={styles.rowMeta}>{place(assistant)}</span>
        {paste?.more && assistant.longerField && (
          <span className={styles.rowMeta}>
            {`${assistant.longerField.plans}: more under “Read”`}
          </span>
        )}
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
        {paste && (
          <Button
            size="row"
            aria-label={
              copied
                ? `Copied: the ${app.displayName} instructions`
                : `Copy the ${app.displayName} instructions`
            }
            aria-live="polite"
            onClick={() => copy(paste.text)}
          >
            <span className={styles.copyLabel}>
              <span aria-hidden="true" className={styles.copyReserve}>
                Copied
              </span>
              <span>{copied ? "Copied" : "Copy"}</span>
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
