import type { ReactNode } from "react";
import styles from "./Switch.module.css";

type SwitchProps = {
  label: string;
  description?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** A change is on its way. The switch keeps its last known state until the answer. */
  busy?: boolean;
  /** On a flow page, among its large fields and buttons. */
  surface?: "page";
};

/** An on/off setting. The whole row is the control, not just the track. */
export function Switch({ label, description, checked, onChange, busy, surface }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-busy={busy || undefined}
      className={surface ? `${styles.row} ${styles.onPage}` : styles.row}
      onClick={() => onChange(!checked)}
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
