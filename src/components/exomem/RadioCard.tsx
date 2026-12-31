import type { ReactNode } from "react";
import styles from "./RadioCard.module.css";

/** One choice of several as a card, with native radio keyboard behavior. */
export function RadioCard({
  name,
  value,
  checked,
  onChange,
  children,
  detail,
  disabled = false,
  stacked = false,
}: {
  name: string;
  value: string;
  checked: boolean;
  onChange: () => void;
  children: ReactNode;
  detail: ReactNode;
  disabled?: boolean;
  /** Home's pane: the detail stands under the name, and the border alone marks the choice. */
  stacked?: boolean;
}) {
  return (
    <label className={stacked ? `${styles.row} ${styles.stacked}` : styles.row}>
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked}
        onChange={onChange}
        disabled={disabled}
      />
      <span className={styles.label}>{children}</span>
      <span className={styles.detail}>{detail}</span>
    </label>
  );
}
