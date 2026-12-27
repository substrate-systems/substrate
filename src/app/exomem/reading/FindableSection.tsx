"use client";

import { useContext, type ReactNode } from "react";
import { FinderContext } from "./finder-context";

/** A section that its page can put away. Without scripts every section shows (reading.module.css). */
export function FindableSection({ id, children }: { id: string; children: ReactNode }) {
  const away = useContext(FinderContext)?.hides(id);
  return (
    <section id={id} data-away={away ? "" : undefined}>
      {children}
    </section>
  );
}
