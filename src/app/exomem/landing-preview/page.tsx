import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PointFieldProvider } from "@/components/exomem/point-field/PointFieldProvider";
import { ThemeToggle } from "@/components/exomem/ThemeToggle";
import base from "../landing/base.module.css";
import { Does } from "../landing/Does";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Evermatter landing preview",
  robots: { index: false, follow: false },
};

/** As for the email preview: a local `next dev` or a Vercel preview, and a 404 anywhere else. */
function previewAllowed(): boolean {
  return process.env.NODE_ENV === "development" || process.env.VERCEL_ENV === "preview";
}

/**
 * "What it does for you" with the tile about voice notes and meetings, which the product does not
 * do yet, so the public page leaves it out. Not linked from anywhere, and never served in
 * production.
 */
export default function LandingPreviewPage() {
  if (!previewAllowed()) notFound();
  return (
    <div className={`brand-evermatter ${base.page}`}>
      <PointFieldProvider>
        <main className={base.above}>
          <div className={base.width}>
            <ThemeToggle turn />
          </div>
          <Does voice />
        </main>
      </PointFieldProvider>
    </div>
  );
}
