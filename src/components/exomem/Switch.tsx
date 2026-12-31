import type { ReactNode } from "react";
import styles from "./Switch.module.css";

type SwitchProps = {
  label: string;
  description?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** page: on a flow page, among its large fields and buttons · panel: a row of Home's panels. */
  surface?: "page" | "panel";
  /** A change is on its way: the switch keeps its last known state and the focus, and takes no other. */
  busy?: boolean;
};

const SURFACE = { page: styles.onPage, panel: styles.inPanel };

/** An on/off setting. The whole row is the control, not just the track. */
export function Switch({ label, description, checked, onChange, busy, surface }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      className={surface ? `${styles.row} ${SURFACE[surface]}` : styles.row}
      onClick={() => {
        if (!busy) onChange(!checked);
      }}
    >
      <span className={styles.text}>
        <span className={styles.label}>{label}</span>
        {description !== undefined && <span className={styles.description}>{description}</span>}
      </span>
      <span className={styles.track} aria-hidden="true">
        <span className={styles.knob} />
      </span>
    </button>
  );
}
