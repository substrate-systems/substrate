"use client";

import { createContext } from "react";

/** A page that shows only some of its sections at a time: Docs, by app and by search. */
export type Finder = {
  hides(id: string): boolean;
  /** Shows a section that the page has put away. */
  reveal(id: string): void;
};

export const FinderContext = createContext<Finder | null>(null);
