import { notFound } from "next/navigation";

/**
 * What an Evermatter address without a page shows: next.config.ts sends those here once no route
 * has matched (product-site.ts). It is built once and always answers 404.
 */
export default function PageNotFound() {
  notFound();
}
