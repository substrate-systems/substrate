"use client";

import { useRef, type ReactNode } from "react";
import { useRouter, useSelectedLayoutSegment } from "next/navigation";
import {
  PointFieldProvider,
  usePointField,
} from "@/components/exomem/point-field/PointFieldProvider";
import { Header } from "../landing/Header";
import { PageChange } from "./PageChange";

/** The header and the point field, which stay while the public pages change under them. */
export function PublicSite({ children }: { children: ReactNode }) {
  // The folder's name and not the address, which has a second form at the product site's root.
  const page = useSelectedLayoutSegment();
  return (
    <PointFieldProvider still={page !== null}>
      <Pages page={page}>{children}</Pages>
    </PointFieldProvider>
  );
}

function Pages({ page, children }: { page: string | null; children: ReactNode }) {
  const header = useRef<HTMLElement>(null);
  const field = usePointField();
  const router = useRouter();
  return (
    <>
      <Header ref={header} page={page} />
      <PageChange page={page} header={header} field={field} open={(href) => router.push(href)}>
        {children}
      </PageChange>
    </>
  );
}
