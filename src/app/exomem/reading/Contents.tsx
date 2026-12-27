"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { FinderContext } from "./finder-context";
import base from "../landing/base.module.css";
import styles from "./reading.module.css";
import type { Chapter } from "./Section";

/** The browser's own jump glides this once. It keeps the address, Back and the focus right. */
function glideOnce() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const root = document.documentElement;
  root.style.scrollBehavior = "smooth";
  requestAnimationFrame(() => root.style.removeProperty("scroll-behavior"));
}

/** The list of contents beside the text; it marks the section that is being read. */
export function Contents({ chapters }: { chapters: Chapter[] }) {
  const finder = useContext(FinderContext);
  const [reading, setReading] = useState<string | null>(null);
  const list = useRef<HTMLElement>(null);
  useEffect(() => {
    const sections = list.current!.closest("main")!.querySelectorAll("section[id]");
    const inView = new Set<Element>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries)
          if (isIntersecting) inView.add(target);
          else inView.delete(target);
        // The last one that begins in the upper third of the window.
        setReading([...sections].findLast((section) => inView.has(section))?.id ?? null);
      },
      { rootMargin: "0px 0px -65% 0px" }
    );
    for (const section of sections) observer.observe(section);
    return () => observer.disconnect();
  }, []);

  return (
    <nav ref={list} className={styles.contents} aria-label="Contents">
      {chapters.map((chapter) => (
        <div key={chapter.title}>
          <p className={base.mono}>{chapter.title}</p>
          <ul>
            {chapter.sections.map(({ id, title }) => (
              <li key={id}>
                <a
                  href={`#${id}`}
                  aria-current={id === reading ? "location" : undefined}
                  onClick={() => {
                    finder?.reveal(id);
                    glideOnce();
                  }}
                >
                  {title}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}
