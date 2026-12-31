import type { ReactNode } from "react";
import { CopyLine } from "../../landing/CopyLine";
import { THEN } from "./commands";
import styles from "./docs.module.css";

/** A text to copy inside the steps of a section; each of its commands shows on a line of its own. */
export function Command({
  text,
  what,
  children = text.split(THEN).map((command, index, { length }) => (
    <span key={command}>
      {command}
      {index < length - 1 && THEN}
    </span>
  )),
}: {
  text: string;
  /** What the button says it copies. */
  what: string;
  children?: ReactNode;
}) {
  return (
    <div className={styles.command}>
      <CopyLine text={text} what={what}>
        {children}
      </CopyLine>
    </div>
  );
}
