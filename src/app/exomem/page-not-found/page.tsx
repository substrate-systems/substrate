import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { notFoundCopy } from "../_journey/copy";

export const metadata: Metadata = {
  title: notFoundCopy.tab,
  robots: { index: false, follow: false },
};

/**
 * What an Evermatter address without a page shows: next.config.ts sends those here once no route
 * has matched (product-site.ts). It is built once and always answers 404.
 */
export default function PageNotFound() {
  notFound();
}
