"use client";

import { createContext, useContext, useState, type ReactNode } from "react";

/** A cell root this tab has unwrapped, with the cell it opens and its version. */
export type HeldRoot = { cellId: string; root: Uint8Array; version: number };

type Holder = readonly [HeldRoot | null, (held: HeldRoot | null) => void];

const HeldRootContext = createContext<Holder | null>(null);

/** One unlock for all of Home: the lock section and the sign-in factor removals share it. */
export function HeldRootProvider({
  children,
  active = true,
}: {
  children: ReactNode;
  active?: boolean;
}) {
  const holder = useState<HeldRoot | null>(null);
  if (!active && holder[0]) holder[1](null);
  return <HeldRootContext.Provider value={holder}>{children}</HeldRootContext.Provider>;
}

/**
 * The tab's held root. Outside a provider each caller keeps its own, so a component rendered on
 * its own (a page without Home, a test) still holds the root it unlocked.
 */
export function useHeldRoot(): Holder {
  const shared = useContext(HeldRootContext);
  const own = useState<HeldRoot | null>(null);
  return shared ?? own;
}
