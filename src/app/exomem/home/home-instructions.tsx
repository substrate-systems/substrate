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
import { ASSISTANTS, fieldsFor, type Assistant } from "./assistant-instructions";
import type { LevelContext } from "./home-api";
import { CopyLine } from "./home-apps";
import { Section } from "./home-chrome";
import { count } from "./home-format";
import type { LevelsView } from "./home-view";
import styles from "./home.module.css";

/** A level Home read from the account, or one the person picked here because none could be read. */
type Level = { key: InvolvementLevelKey; note: string };

function savedLevel(levels: LevelsView, context: LevelContext): Level | null {
  const row =
    levels.state === "live" ? levels.rows.find((known) => known.context === context) : null;
  if (!row) return null;
  const label = involvementLevel(row.level).label;
  return { key: row.level, note: row.isDefault ? `${label} · default` : label };
}

function place(assistant: Assistant, fields: number) {
  if (assistant.file) return assistant.file;
  const where = assistant.where ?? [];
  // With more than one paste, the guide's field label names only the first field.
  return (fields > 1 ? where.slice(0, -1) : where).join(" → ");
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
  const fields = level ? fieldsFor(assistant, level.key) : [];
  const label = level ? involvementLevel(level.key).label : "";
  const meta = [`Paste in · ${place(assistant, fields.length)}`];
  if (level?.note) meta.push(level.note);
  return (
    <div className={`${styles.row} ${styles.instructionRow}`}>
      <div className={styles.rowText}>
        <span className={styles.rowTitle}>{assistant.name}</span>
        <span className={styles.rowMeta}>{meta.join(" · ")}</span>
      </div>
      {fields.length > 0 && (
        <div className={styles.instructionCopies}>
          {fields.map((field, index) => (
            <CopyLine
              key={index}
              text={
                fields.length > 1
                  ? `Field ${index + 1} of ${fields.length} · ${count(field.length)} characters`
                  : `${label} instructions · ${count(field.length)} characters`
              }
              value={field}
              label={
                fields.length > 1
                  ? `field ${index + 1} of the ${assistant.name} instructions`
                  : `the ${assistant.name} instructions`
              }
            />
          ))}
          <button
            type="button"
            className={`${styles.textToggle} ${phone.hitArea}`}
            aria-expanded={showFull}
            onClick={() => setShowFull(!showFull)}
          >
            {showFull ? "Hide the full text" : "Read the full text"}
          </button>
          {showFull && <pre className={styles.fullText}>{fields.join("\n\n")}</pre>}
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
