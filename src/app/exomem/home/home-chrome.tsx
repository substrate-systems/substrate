"use client";

import { createContext, useContext, type ReactNode } from "react";
import web from "./home-web.module.css";
import styles from "./home.module.css";

/** The top of a page that has no way back: what is true now, and beside it what to do about it. */
export function Hero({
  headline,
  line,
  children,
  action,
}: {
  headline: string;
  line?: ReactNode;
  /** In place of the line, such as what the memory does at this moment. */
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className={styles.hero}>
      <div className={`${styles.heroText} ${web.clear}`}>
        <h1>{headline}</h1>
        {line && <p>{line}</p>}
        {children}
      </div>
      {action}
    </div>
  );
}

const InPane = createContext(false);

/** Home's pane has the title of the one section in it, so the section draws neither title nor panel. */
export function PaneSection({ children }: { children: ReactNode }) {
  return <InPane value={true}>{children}</InPane>;
}

/** A titled panel. An `id` makes it a link target, as the Cloud transfer tools do for "Your data". */
export function Section({
  id,
  title,
  hidden,
  children,
}: {
  id?: string;
  title: string;
  /** While its rows still ask whether they have something to show. */
  hidden?: boolean;
  children: ReactNode;
}) {
  if (useContext(InPane)) return children;
  return (
    <section id={id} className={styles.panel} hidden={hidden}>
      <h2 className={styles.sectionTitle}>{title}</h2>
      {children}
    </section>
  );
}
