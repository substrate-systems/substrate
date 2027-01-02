"use client";

import { useRouter } from "next/navigation";
import { useCallback } from "react";
import type { LibraryPage } from "@/lib/exomem-hosted/cloud-library";
import { NoteMarkdown } from "../viewer/note-markdown";
import { PageHead } from "./home-frame";
import { Grey, Line } from "./home-placeholders";
import { useHome } from "./home-provider";
import { KindIcon } from "./library-icon";
import { changedOn, kindWord, libraryHref, pageHref, pageRef, shownTitle } from "./library-kinds";
import { OutOfReach, StillLoading } from "./library-parts";
import { useLibraryRead } from "./library-reads";
import { importedText } from "./library-source";
import styles from "./home-library.module.css";

const LEFT_OUT = {
  later_parts: "This is the first part of a longer text. Ask one of your apps for the rest.",
  readings:
    "The page also has details of how this picture was read, and any corrections. They are not shown here.",
  all_but_excerpt: "Only an excerpt of this page is available here.",
} as const;

/** One saved page, to read. */
export default function OnePage({ id }: { id: string }) {
  const { clock } = useHome();
  const router = useRouter();
  const ref = pageRef(id);
  const read = useLibraryRead<LibraryPage | null>("page", ref ? { ref } : null);
  const open = useCallback(
    (to: string) => {
      const href = pageHref(to);
      if (href) router.push(href);
    },
    [router]
  );
  const through = [{ href: libraryHref(), title: "Library" }];
  const note = read.state === "live" ? read.value : undefined;
  if (!ref || note === null)
    return (
      <>
        <PageHead page="library" title="Page" through={through} />
        <p className={styles.empty}>This page could not be found in your memory.</p>
      </>
    );
  if (!note)
    return (
      <>
        <PageHead page="library" title="Page" through={through} />
        {read.state === "failed" ? (
          <OutOfReach what="This page" again={read.again} />
        ) : (
          <div aria-busy="true">
            <StillLoading />
            <Grey className={styles.article}>
              {[420, 560, 520, 380].map((width) => (
                <p key={width}>
                  <Line width={width} />
                </p>
              ))}
            </Grey>
          </div>
        )}
      </>
    );
  const kind = (note.type === "entity" && note.kind) || note.type;
  const title = shownTitle(note.title);
  const day = changedOn(note.updated, clock);
  const imported = note.leftOut === "all_but_excerpt" ? null : importedText(note.body);
  const markdown = (body: string, everyWord = false) => (
    <NoteMarkdown body={body} title={note.title ?? title} everyWord={everyWord} onRead={open} />
  );
  return (
    <>
      <PageHead page="library" title={title} through={through} />
      <p className={styles.about}>
        {kind && <KindIcon kind={kind} />}
        {kind && <span>{kindWord(kind)}</span>}
        {day && <span>changed {day}</span>}
        {imported && <span>copied from a file</span>}
      </p>
      <article className={styles.article}>
        {note.summary && <p className={styles.lead}>{note.summary}</p>}
        {note.notes && <NoteMarkdown body={note.notes} title={title} onRead={open} />}
        {note.leftOut === "all_but_excerpt" ? (
          <p>{note.body}</p>
        ) : !imported ? (
          markdown(note.body)
        ) : imported.markdown ? (
          markdown(imported.text, true)
        ) : (
          <p className={styles.original}>{imported.text}</p>
        )}
        {(note.leftOut || note.notesCut) && (
          <p className={styles.note}>
            {note.leftOut
              ? LEFT_OUT[note.leftOut]
              : "The notes on this page are longer than shown."}
          </p>
        )}
        {imported && (
          <details className={styles.note}>
            <summary>About the original file</summary>
            {markdown(imported.about)}
          </details>
        )}
      </article>
    </>
  );
}
