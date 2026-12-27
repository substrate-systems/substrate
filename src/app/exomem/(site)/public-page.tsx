import type { ReactNode } from "react";
import Link from "next/link";
import { productHref } from "@/lib/exomem/product-href";
import base from "../landing/base.module.css";
import { Footer } from "../landing/Footer";
import { Contents } from "../reading/Contents";
import { Opening, type OpeningDrawing } from "../reading/Opening";
import styles from "../reading/reading.module.css";
import { chaptersOf } from "../reading/Section";

/** The text and the foot of a public page; layout.tsx has what stands around them. */
export function ExomemPublicFrame({ children }: { children: ReactNode }) {
  return (
    <>
      <main className={base.above}>
        <div className={base.width}>{children}</div>
      </main>
      <Footer>
        <Link href={productHref("/exomem/benchmarks")} className={base.link}>
          Benchmarks
        </Link>
      </Footer>
    </>
  );
}

/**
 * A public page for reading. Its text is made of `Section`s, which are its direct children; the
 * list of contents beside the text comes from them.
 */
export function ExomemPublicPage({
  title,
  note,
  drawing,
  search,
  start,
  children,
}: {
  title: string;
  /** One line under the title: the date of the last revision, or who the page is for. */
  note: string;
  drawing: OpeningDrawing;
  /** Above the list of contents. */
  search?: ReactNode;
  /** Before the first section. */
  start: ReactNode;
  children: ReactNode;
}) {
  return (
    <ExomemPublicFrame>
      <div className={styles.main}>
        <Opening title={title} note={note} {...drawing} />
        <div className={styles.columns}>
          <div className={styles.aside}>
            {search}
            <Contents chapters={chaptersOf(children)} />
          </div>
          <div className={styles.content}>
            <div>{start}</div>
            {children}
          </div>
        </div>
      </div>
    </ExomemPublicFrame>
  );
}
