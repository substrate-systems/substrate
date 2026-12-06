import type { Metadata } from "next";
import home from "../home/home.module.css";
import DeleteClient from "./delete-client";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Delete your Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default function DeleteExomemPage() {
  return (
    <main className={`${home.page} brand-evermatter`}>
      <DeleteClient />
    </main>
  );
}
