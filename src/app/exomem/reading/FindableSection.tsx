"use client";

import { useContext, type ReactNode } from "react";
import { FinderContext } from "./finder-context";
import { useHydrated } from "./use-hydrated";

/** A section that its page can put away. Without scripts every section shows (reading.module.css). */
export function FindableSection({ id, children }: { id: string; children: ReactNode }) {
  const away = useContext(FinderContext)?.hides(id);
  const hydrated = useHydrated();
  return (
    <section id={id} data-away={away ? (hydrated ? "" : "until-asked") : undefined}>
      {children}
    </section>
  );
}
