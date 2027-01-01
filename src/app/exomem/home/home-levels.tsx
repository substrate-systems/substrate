"use client";

import { SegmentedSwitch } from "@/components/exomem/SegmentedSwitch";
import { INVOLVEMENT_LEVELS, involvementLevel } from "@/components/exomem/involvement-levels";
import type { LevelContext, LevelKey } from "./home-api";
import { LevelPlaceholder } from "./home-placeholders";
import type { LevelsView } from "./home-view";
import styles from "./home.module.css";

const OPTIONS = INVOLVEMENT_LEVELS.map((level) => ({ value: level.key, label: level.label }));

/** "ChatGPT", "ChatGPT and Claude", "ChatGPT, Claude and Codex". */
function named(names: readonly string[]): string {
  const unique = [...new Set(names)];
  const last = unique.pop() ?? "";
  return unique.length ? `${unique.join(", ")} and ${last}` : last;
}

/**
 * How much Evermatter joins in for one app. Evermatter keeps one level for all chat apps and one
 * for all coding agents, so the other apps that change with it are named before the change.
 */
export function LevelSwitch({
  view,
  context,
  appName,
  others,
  pending,
  message,
  onChange,
}: {
  view: LevelsView;
  context: LevelContext;
  appName: string;
  /** The other connected apps of the same kind. */
  others: readonly string[];
  /** The context whose write is in flight. */
  pending: LevelContext | null;
  /** What the last refused write means, until the next change. */
  message: string | null;
  onChange: (context: LevelContext, level: LevelKey, revision: string) => void;
}) {
  if (view.state === "hidden") return null;
  if (view.state === "loading") {
    return (
      <>
        <p className="sr-only">Reading your levels…</p>
        <LevelPlaceholder />
      </>
    );
  }
  if (view.state !== "live") return <p className={styles.levelNote}>{view.text}</p>;
  const level = view.rows.find((row) => row.context === context)!.level;
  const locked = view.lockedText !== null;
  return (
    <div className={styles.level}>
      <div className={locked ? styles.locked : undefined}>
        {/* A fieldset cannot take the switch off the keyboard while a write is away: it says so. */}
        <fieldset
          className={styles.fieldset}
          disabled={locked}
          aria-disabled={pending !== null || undefined}
          aria-busy={pending === context || undefined}
        >
          <SegmentedSwitch
            size="row"
            label={`How much Evermatter joins in for ${appName}`}
            options={OPTIONS}
            value={level}
            onChange={(next) => {
              if (pending === null && next !== level) onChange(context, next, view.revision);
            }}
          />
        </fieldset>
      </div>
      <p className={styles.levelDescription}>{involvementLevel(level).description}</p>
      {others.length > 0 && !locked && (
        <p className={styles.levelNote}>Also changes {named(others)}.</p>
      )}
      <p className={styles.levelNote} role="status">
        {message ?? view.lockedText}
      </p>
    </div>
  );
}
