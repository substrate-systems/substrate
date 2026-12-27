import type { ReactNode } from "react";
import base from "../landing/base.module.css";
import { LandingSession } from "../landing/LandingSession";
import { PublicSite } from "./PublicSite";

/** The landing and the pages for reading: one ground, one header, one point field. */
export default function PublicSiteLayout({ children }: { children: ReactNode }) {
  return (
    <LandingSession className={`brand-evermatter ${base.page}`}>
      <PublicSite>{children}</PublicSite>
    </LandingSession>
  );
}
