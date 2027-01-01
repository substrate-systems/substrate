import { Children, isValidElement, type ReactNode } from "react";
import { FindableSection } from "./FindableSection";

export type SectionProps = {
  /** The fragment that links to the section name. */
  id: string;
  title: string;
  /** Where the list of contents puts it; sections of one chapter follow each other. */
  chapter?: string;
  /** What the section says, in a line or two of everyday words. */
  gist?: string;
  children: ReactNode;
};

/** One section of a public page. It carries no styles of its own: the page gives them. */
export function Section({ id, title, gist, children }: SectionProps) {
  return (
    <FindableSection id={id}>
      <h2>{title}</h2>
      {gist && <p data-gist>{gist}</p>}
      <div data-prose>{children}</div>
    </FindableSection>
  );
}

export type Chapter = { title: string; sections: { id: string; title: string }[] };

/** The list of contents of a page, from the sections that are its direct children. */
export function chaptersOf(children: ReactNode): Chapter[] {
  const chapters: Chapter[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement<SectionProps>(child) || child.type !== Section) return;
    const { id, title, chapter = "On this page" } = child.props;
    if (chapters.at(-1)?.title !== chapter) chapters.push({ title: chapter, sections: [] });
    chapters.at(-1)!.sections.push({ id, title });
  });
  return chapters;
}
