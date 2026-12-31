import { NEUTRAL_SIGN } from "./home-view";
import styles from "./home.module.css";

/**
 * The sign of an app: a letter, until the vendors allow their logos (design.md (av)). Every place
 * of Home that shows an app draws it here, so a logo has one place to come in.
 */
export function AppSign({
  sign,
  size = "row",
  active = false,
}: {
  /** What `appGlyph` gives, or null for an app that is still to be added. */
  sign: string | null;
  /** row: 36 px · line: 22 px, in a line of text · card: 46 px · tile: 60 px · dock: 64 px · first: 84 px. */
  size?: "row" | "line" | "card" | "tile" | "dock" | "first";
  /** The app uses the memory at this moment. */
  active?: boolean;
}) {
  return (
    <span
      className={[styles.sign, styles[`sign_${size}`], sign === null && styles.signAdd]
        .filter(Boolean)
        .join(" ")}
      data-active={active || undefined}
      aria-hidden="true"
    >
      {sign === NEUTRAL_SIGN ? <span className={styles.signWord}>{sign}</span> : (sign ?? "+")}
    </span>
  );
}
