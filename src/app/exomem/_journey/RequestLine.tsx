import { consentCopy } from "./copy";
import styles from "./journey.module.css";

/** At the foot of each step of an app's request: where it comes from, which a name cannot say. */
export function RequestLine({ from }: { from: string }) {
  return (
    <p className={styles.request} data-field-clear>
      {consentCopy.requestFrom(from)}
    </p>
  );
}
