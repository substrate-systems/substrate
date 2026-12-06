import type { Metadata } from "next";
import home from "../../home/home.module.css";
import RestoreClient from "./restore-client";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Evermatter restores",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default function OperatorRestoresPage() {
  return (
    <main className={`${home.page} brand-evermatter`}>
      <RestoreClient />
    </main>
  );
}
