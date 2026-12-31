import type { ReactNode } from "react";
import { Button } from "./Button";
import styles from "./LiveLine.module.css";

type LiveLineProps = {
  /** One line about what is happening now ("Claude Code recalled 4 notes · 12 s ago"). */
  children: ReactNode;
  paused?: boolean;
  /** Offers Pause / Resume (the viewer). */
  onTogglePause?: () => void;
  /** viewer: the viewer's header line · home: Home's status line, quieter and a size up. */
  variant?: "viewer" | "home";
  /**
   * Home: names the event the line describes. When it changes, the text fades in again;
   * a ticking time ("12 s ago" → "13 s ago") keeps the same key and holds still.
   */
  eventKey?: string;
  /** Whose event it is: Home draws the app's sign after the dot, the viewer a letter for the dot. */
  glyph?: ReactNode;
  active?: boolean;
};

/** A dot and one line about the memory's use. The dot blinks amber while it is in use right now. */
export function LiveLine({
  children,
  paused = false,
  onTogglePause,
  variant = "viewer",
  eventKey,
  glyph,
  active = true,
}: LiveLineProps) {
  const classes = [
    styles.live,
    variant === "home" && styles.home,
    (paused || !active) && styles.paused,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <span className={classes}>
      {(variant === "home" || !glyph) && <span className={styles.dot} aria-hidden="true" />}
      {glyph && (
        <span className={styles.glyph} aria-hidden="true">
          {glyph}
        </span>
      )}
      <span key={eventKey} className={styles.text}>
        {children}
      </span>
      {onTogglePause && (
        <Button variant="ghost" onClick={onTogglePause}>
          {paused ? "Resume" : "Pause"}
        </Button>
      )}
    </span>
  );
}
