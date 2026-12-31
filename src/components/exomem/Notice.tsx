import type { ReactNode } from "react";
import styles from "./Notice.module.css";

type NoticeProps = {
  children: ReactNode;
  /** The notice's one action, usually a secondary <Button>. */
  action?: ReactNode;
  /** The person must act now: an ink line around it, or a stronger one on a flow page. */
  attention?: boolean;
  /** column: action under the text at every width · row: Home's notice, the action on the right. */
  layout?: "column" | "row";
  /** home: the Home board's notice · flow: a flow page's. */
  size?: "home" | "flow";
};

/** A notice, shown only while it is true: what happened, and the one thing to do. */
export function Notice({
  children,
  action,
  attention = false,
  layout = "column",
  size = "home",
}: NoticeProps) {
  const classes = [
    styles.notice,
    attention && styles.attention,
    layout === "row" && styles.row,
    size === "flow" && styles.flow,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={classes}>
      <span className={styles.text}>{children}</span>
      {action}
    </div>
  );
}
