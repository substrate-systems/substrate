import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import styles from "./home.module.css";

/** The small arrow of a row or a tile that opens something. */
export function Chevron() {
  return (
    <svg className={styles.chevron} width="9" height="14" viewBox="0 0 8 12" aria-hidden="true">
      <path d="M1.5 1l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

type Face = {
  title: ReactNode;
  /** The small second line. */
  meta?: ReactNode;
  /** At the end of the row: what is set now. */
  value?: ReactNode;
};

function RowFace({ title, meta, value }: Face) {
  return (
    <>
      <span className={styles.rowText}>
        <span className={styles.rowTitle}>{title}</span>
        {meta && <span className={styles.rowMeta}>{meta}</span>}
      </span>
      {value && <span className={styles.rowValue}>{value}</span>}
    </>
  );
}

/** A row that says something, with its own small controls at the end. */
export function Row({ children, ...face }: Face & { children?: ReactNode }) {
  return (
    <div className={styles.row}>
      <RowFace {...face} />
      {children}
    </div>
  );
}

/** A row that opens something: all of it is the control. */
export function RowButton({
  title,
  meta,
  value,
  ...rest
}: Face &
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "title" | "value"> & {
    ref?: Ref<HTMLButtonElement>;
  }) {
  return (
    <button type="button" {...rest} className={`${styles.row} ${styles.rowOpens}`}>
      <RowFace title={title} meta={meta} value={value} />
      <Chevron />
    </button>
  );
}

/** The same for a page outside Home, such as the access log. */
export function RowLink({ href, ...face }: Face & { href: string }) {
  return (
    <a href={href} className={`${styles.row} ${styles.rowOpens}`}>
      <RowFace {...face} />
      <Chevron />
    </a>
  );
}
