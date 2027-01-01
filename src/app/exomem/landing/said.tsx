import type { ReactNode } from "react";
import { AppMark } from "@/components/exomem/AppMark";
import { DotE } from "@/components/exomem/DotE";
import base from "./base.module.css";
import styles from "./said.module.css";
import type { DemoApp } from "./story";

/** The person in a chat. */
export function Person() {
  return (
    <span className={styles.person} aria-hidden="true">
      <svg viewBox="0 0 20 20">
        <circle cx="10" cy="6.8" r="3.3" />
        <path d="M3.6 17c.7-3.5 3.2-5.2 6.4-5.2s5.7 1.7 6.4 5.2" />
      </svg>
    </span>
  );
}

export function YouSay({
  children,
  file,
  className = "",
}: {
  children: ReactNode;
  file?: { name: string; pages: string };
  className?: string;
}) {
  return (
    <div className={`${styles.you} ${file ? styles.withFile : ""} ${className}`}>
      {file && (
        <span className={styles.file}>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M5 3h7l3.5 3.5V17H5zM12 3v3.5h3.5M7.5 10.5h5.5M7.5 13.5h5.5" />
          </svg>
          <span>
            <b>{file.name}</b>
            {file.pages}
          </span>
        </span>
      )}
      <p>{children}</p>
      <Person />
    </div>
  );
}

export function AppSays({
  app,
  children,
  className = "",
}: {
  app: DemoApp;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`${styles.app} ${className}`}>
      <AppMark app={app} inChat />
      <div>{children}</div>
    </div>
  );
}

/** What the memory did for the answer below or above it. */
export function MemoryNote({ children }: { children: ReactNode }) {
  return (
    <div className={styles.kept}>
      <i className={styles.light} />
      <DotE />
      <span>{children}</span>
    </div>
  );
}

/** A sentence that arrives word by word. Give it a new key to play it again. */
export function Words({ text }: { text: string }) {
  return text.split(" ").map((word, index) => (
    <span key={index} className={base.word} style={{ animationDelay: `${index * 38}ms` }}>
      {`${word} `}
    </span>
  ));
}
