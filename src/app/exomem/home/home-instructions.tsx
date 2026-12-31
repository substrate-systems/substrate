"use client";

import { useState } from "react";
import phone from "@/components/exomem/phone.module.css";
import { SegmentedSwitch } from "@/components/exomem/SegmentedSwitch";
import {
  INVOLVEMENT_LEVELS,
  involvementLevel,
  type InvolvementLevelKey,
} from "@/components/exomem/involvement-levels";
import { HOME_INSTRUCTIONS_ANCHOR } from "@/lib/exomem/home-anchors";
import { ASSISTANTS, pasteFor, type Assistant } from "./assistant-instructions";
import type { LevelContext } from "./home-api";
import { CopyLine } from "./home-apps";
import { Section } from "./home-chrome";
import { count, list } from "./home-format";
import type { LevelsView } from "./home-view";
import styles from "./home.module.css";

/** A level Home read from the account, or one the person picked here because none could be read. */
type Level = { key: InvolvementLevelKey; note: string };

function savedLevel(levels: LevelsView, context: LevelContext): Level | null {
  const row =
    levels.state === "live" ? levels.rows.find((known) => known.context === context) : null;
  if (!row) return null;
  const label = involvementLevel(row.level).label;
  return { key: row.level, note: label };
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

function AssistantInstructions({
  assistant,
  level,
}: {
  assistant: Assistant;
  /** Null while no level is known or picked: the row then names only the place. */
  level: Level | null;
}) {
  const [showFull, setShowFull] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const paste = level && pasteFor(assistant, level.key);
  const confirm = assistant.confirm ? `, then “${assistant.confirm}”` : "";
  const meta = [`Paste in · ${assistant.file ?? assistant.where?.join(" → ")}${confirm}`];
  if (level?.note) meta.push(level.note);
  return (
    <div className={`${styles.row} ${styles.instructionRow}`}>
      <div className={styles.rowText}>
        <span className={styles.rowTitle}>{assistant.name}</span>
        <span className={styles.rowMeta}>{meta.join(" · ")}</span>
        {assistant.onPhone && (
          <span className={styles.rowMeta}>{`On a phone · ${assistant.onPhone.join(" → ")}`}</span>
        )}
      </div>
      {level && paste && (
        <div className={styles.instructionCopies}>
          <CopyLine
            text={`${involvementLevel(level.key).label} instructions · ${count(paste.text.length)} characters`}
            value={paste.text}
            label={`the ${assistant.name} instructions`}
          />
          <Toggle open={showFull} onToggle={() => setShowFull(!showFull)}>
            {showFull ? "Hide the full text" : "Read the full text"}
          </Toggle>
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
        </div>
      )}
    </div>
  );
}

/** Top-level, so the text every assistant needs is found without opening "Add another app". */
export function Instructions({ levels }: { levels: LevelsView }) {
  // Only when the saved levels cannot be read: the person picks which level's text to copy.
  const [picked, setPicked] = useState<InvolvementLevelKey | null>(null);
  if (levels.state === "loading")
    return <Section id={HOME_INSTRUCTIONS_ANCHOR} title="Instructions" />;
  const known = levels.state === "live";
  return (
    <Section id={HOME_INSTRUCTIONS_ANCHOR} title="Instructions">
      {!known && (
        <div className={`${styles.row} ${styles.instructionRow}`}>
          {/* "How much Evermatter joins in" says why the level is unknown; this only asks. */}
          <span className={styles.rowMeta}>Pick a level to copy its text.</span>
          <SegmentedSwitch
            size="row"
            label="Level of the instructions to copy"
            options={INVOLVEMENT_LEVELS.map((option) => ({
              value: option.key,
              label: option.label,
            }))}
            value={picked}
            onChange={setPicked}
          />
        </div>
      )}
      {ASSISTANTS.map((assistant) => (
        <AssistantInstructions
          key={assistant.id}
          assistant={assistant}
          level={
            known
              ? savedLevel(levels, assistant.context)
              : picked
                ? { key: picked, note: "" }
                : null
          }
        />
      ))}
    </Section>
  );
}
