"use client";

import { useState } from "react";
import phone from "@/components/exomem/phone.module.css";
import { involvementLevel, type InvolvementLevelKey } from "@/components/exomem/involvement-levels";
import { ASSISTANTS, fieldsFor, type Assistant } from "./assistant-instructions";
import { HOME_INSTRUCTIONS_ANCHOR } from "@/lib/exomem/home-anchors";
import { CopyLine } from "./home-apps";
import { Section } from "./home-chrome";
import { count } from "./home-format";
import type { LevelContext } from "./home-api";
import type { LevelsView } from "./home-view";
import styles from "./home.module.css";

// Evermatter's documented defaults (docs/prominence.md): hookless chat apps start at
// maximal, coding agents at balanced. Shown only while the saved level is not known.
const DEFAULT_LEVEL: Record<LevelContext, InvolvementLevelKey> = {
  conversation: "maximal",
  coding: "balanced",
};

function levelFor(levels: LevelsView, context: LevelContext) {
  const row =
    levels.state === "live" ? levels.rows.find((known) => known.context === context) : null;
  return row
    ? { key: row.level, isDefault: row.isDefault }
    : { key: DEFAULT_LEVEL[context], isDefault: true };
}

function place(assistant: Assistant, fields: number) {
  if (assistant.file) return assistant.file;
  const where = assistant.where ?? [];
  // With more than one paste, the guide's field label names only the first field.
  return (fields > 1 ? where.slice(0, -1) : where).join(" → ");
}

function AssistantInstructions({
  assistant,
  levels,
}: {
  assistant: Assistant;
  levels: LevelsView;
}) {
  const [showFull, setShowFull] = useState(false);
  const level = levelFor(levels, assistant.context);
  const label = involvementLevel(level.key).label;
  const fields = fieldsFor(assistant, level.key);
  return (
    <div className={`${styles.row} ${styles.instructionRow}`}>
      <div className={styles.rowText}>
        <span className={styles.rowTitle}>{assistant.name}</span>
        <span className={styles.rowMeta}>
          {`Paste in · ${place(assistant, fields.length)} · ${label}${level.isDefault ? " · default" : ""}`}
        </span>
      </div>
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
    </div>
  );
}

/** Top-level, so the text every assistant needs is found without opening "Add another app". */
export function Instructions({ levels }: { levels: LevelsView }) {
  if (levels.state === "loading")
    return <Section id={HOME_INSTRUCTIONS_ANCHOR} title="Instructions" />;
  return (
    <Section id={HOME_INSTRUCTIONS_ANCHOR} title="Instructions">
      {ASSISTANTS.map((assistant) => (
        <AssistantInstructions key={assistant.id} assistant={assistant} levels={levels} />
      ))}
    </Section>
  );
}
