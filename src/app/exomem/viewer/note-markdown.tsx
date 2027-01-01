"use client";

import { useMemo, type ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { unified } from "unified";
import remarkRehype from "remark-rehype";
import rehypeReact from "rehype-react";
import { toString } from "mdast-util-to-string";
import { drawable, leadsTo, parseEveryWord, parseKeptPage } from "@/lib/exomem/markdown";

/** The note's own heading and first prose paragraph supply its reader and preview. */
export function describeNote(body: string) {
  const tree = drawable(body, parseKeptPage);
  if (!tree) return { heading: null, summary: null };
  const heading = tree.children.find((node) => node.type === "heading" && node.depth === 1);
  const paragraph = tree.children.find((node) => node.type === "paragraph");
  return {
    heading: heading ? toString(heading, { includeHtml: false }) : null,
    summary: paragraph ? toString(paragraph, { includeHtml: false }) : null,
  };
}

/** Parsed Markdown becomes React elements. Raw HTML and remote image requests stay disabled. */
export function NoteMarkdown({
  body,
  title,
  everyWord = false,
  onRead,
}: {
  body: string;
  title: string;
  /** For a text from elsewhere: what reads as HTML is shown as words, not left out. */
  everyWord?: boolean;
  onRead: (ref: string) => void;
}) {
  return useMemo(() => {
    function Link({ href, children }: { href?: string; children?: ReactNode }) {
      const leads = href ? leadsTo(href) : null;
      if (!href || !leads) return <span>{children}</span>;
      if (leads === "page")
        return (
          <button type="button" onClick={() => onRead(href)}>
            {children}
          </button>
        );
      return (
        <a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
          {children}
        </a>
      );
    }
    function Image({ alt }: { alt?: string }) {
      return alt ? <span>{alt}</span> : null;
    }
    const tree = drawable(body, everyWord ? parseEveryWord : parseKeptPage);
    if (!tree) return <p style={{ whiteSpace: "pre-wrap" }}>{body}</p>;
    const first = tree.children[0];
    if (first?.type === "heading" && first.depth === 1 && toString(first).trim() === title.trim())
      tree.children.shift();
    const renderer = unified()
      .use(remarkRehype)
      .use(rehypeReact, { Fragment, jsx, jsxs, components: { a: Link, img: Image } });
    return renderer.stringify(renderer.runSync(tree)) as ReactNode;
  }, [body, title, everyWord, onRead]);
}
