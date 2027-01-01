import type { ReactNode } from "react";
import styles from "./home-library.module.css";

/** The approved Home's sign of each kind of page, on a square of 20. */
const SIGNS: Record<string, ReactNode> = {
  person: (
    <>
      <circle cx="10" cy="7" r="3.2" />
      <path d="M3.8 17c.6-3.6 3-5.2 6.2-5.2s5.6 1.6 6.2 5.2" />
    </>
  ),
  organization: (
    <>
      <path d="M4 17V4.5h7V17M11 8.5h5V17M2.5 17h15M6.5 7.5h2M6.5 10.5h2M6.5 13.5h2" />
    </>
  ),
  equipment: (
    <>
      <path d="M12.8 3.3a4 4 0 0 0-3.7 5.6l-5.6 5.6 2 2 5.6-5.6a4 4 0 0 0 5.3-4.7l-2.3 2.2-2-.4-.4-2z" />
    </>
  ),
  product: (
    <>
      <path d="M3.5 3.5h6l7 7-6 6-7-7z" />
      <circle cx="7" cy="7" r="1.1" />
    </>
  ),
  place: (
    <>
      <path d="M10 17.2c3.6-4 5.2-6.6 5.2-8.9a5.2 5.2 0 0 0-10.4 0c0 2.3 1.6 4.9 5.2 8.9z" />
      <circle cx="10" cy="8.2" r="1.8" />
    </>
  ),
  concept: (
    <>
      <circle cx="10" cy="10" r="6.7" />
      <circle cx="10" cy="10" r="1.5" />
    </>
  ),
  decision: (
    <>
      <path d="M10 17v-6L5 6M10 11l5-5M5 9V5.5h3.5M11.5 5.5H15V9" />
    </>
  ),
  library: (
    <>
      <path d="M7 5l-4 5 4 5M13 5l4 5-4 5" />
    </>
  ),
  animal: (
    <>
      <path d="M6.3 14.8c0-2 1.8-3.6 3.7-3.6s3.7 1.6 3.7 3.6c0 1.5-1.3 1.9-3.7 1.9s-3.7-.4-3.7-1.9z" />
      <circle cx="4.8" cy="9.3" r="1.2" />
      <circle cx="8" cy="5.8" r="1.2" />
      <circle cx="12" cy="5.8" r="1.2" />
      <circle cx="15.2" cy="9.3" r="1.2" />
    </>
  ),
  media: (
    <>
      <path d="M3 5h14v10H3zM8.5 8l3.5 2-3.5 2z" />
    </>
  ),
  entity: (
    <>
      <circle cx="10" cy="10" r="6.5" />
    </>
  ),
  insight: (
    <>
      <path d="M7.5 14.5h5M8.5 17h3M7.5 14.5c0-2-2.3-2.7-2.3-6a4.8 4.8 0 0 1 9.6 0c0 3.3-2.3 4-2.3 6" />
    </>
  ),
  "research-note": (
    <>
      <circle cx="8.5" cy="8.5" r="5" />
      <path d="M12.3 12.3L17 17" />
    </>
  ),
  failure: (
    <>
      <path d="M16.5 15.5c0-5-3-7.5-7-7.5H4M7.5 4L3.5 8l4 4" />
    </>
  ),
  pattern: (
    <>
      <path d="M3 3.5h5.5V9H3zM11.5 3.5H17V9h-5.5zM3 11.5h5.5V17H3zM11.5 14.3H17" />
    </>
  ),
  experiment: (
    <>
      <path d="M8 3v5l-4.3 7.2c-.5.9 0 1.8 1 1.8h10.6c1 0 1.5-.9 1-1.8L12 8V3M6.8 3h6.4M6 12.5h8" />
    </>
  ),
  "production-log": (
    <>
      <path d="M5 17V3.5M5 4.5h10l-2.2 3 2.2 3H5" />
    </>
  ),
  recipe: (
    <>
      <path d="M3.5 9h13v3.5a3.5 3.5 0 0 1-3.5 3.5H7a3.5 3.5 0 0 1-3.5-3.5zM7.5 6.5c0-1.2 1-1.2 1-2.5M11.5 6.5c0-1.2 1-1.2 1-2.5" />
    </>
  ),
  procedure: (
    <>
      <path d="M5 3.5h10v13H5zM7.5 7h5M7.5 10h5M7.5 13h3" />
    </>
  ),
  profile: (
    <>
      <path d="M3.5 6h6M13 6h3.5M3.5 14h3M10 14h6.5" />
      <circle cx="11.2" cy="6" r="1.7" />
      <circle cx="8.2" cy="14" r="1.7" />
    </>
  ),
  skill: (
    <>
      <path d="M4 4.5h12M4 10h7M4 15.5h5M12.2 13.2l2 2 3.3-4" />
    </>
  ),
  source: (
    <>
      <path d="M5 3h7l3.5 3.5V17H5zM12 3v3.5h3.5" />
    </>
  ),
  evidence: (
    <>
      <path d="M10 2.8l6 2.2v4.5c0 3.7-2.5 6.2-6 7.7-3.5-1.5-6-4-6-7.7V5z" />
      <path d="M7.3 10l2 2 3.4-4" />
    </>
  ),
  note: (
    <>
      <path d="M4 3.5h12v13H4zM7 7.5h6M7 10.5h6M7 13.5h3.5" />
    </>
  ),
  topic: (
    <>
      <path d="M7.5 3.5L6 16.5M14 3.5l-1.5 13M3.5 7.5h13M3 12.5h13" />
    </>
  ),
  project: (
    <>
      <path d="M2.5 5h5l1.5 2h8.5v9h-15z" />
    </>
  ),
  relation: (
    <>
      <circle cx="4.8" cy="10" r="2.3" />
      <circle cx="15.2" cy="10" r="2.3" />
      <path d="M7.1 10h5.8" />
    </>
  ),
  table: (
    <>
      <path d="M3 4.5h14v11H3zM3 8.5h14M8 8.5v7" />
    </>
  ),
  plan: (
    <>
      <path d="M4 4.5h12v12H4zM4 8h12M7.5 2.8v3M12.5 2.8v3" />
    </>
  ),
  image: (
    <>
      <path d="M3 4.5h14v11H3zM3 13l4-4 3.5 3.5L13 10l4 3.5" />
      <circle cx="13" cy="7.3" r=".9" />
    </>
  ),
  pdf: (
    <>
      <path d="M5 3h7l3.5 3.5V17H5zM12 3v3.5h3.5M7.5 10.5h5.5M7.5 13.5h5.5" />
    </>
  ),
  docx: (
    <>
      <path d="M5 3h10v14H5zM7.5 6.5h5M7.5 9h5M7.5 11.5h5M7.5 14h2.5" />
    </>
  ),
  xlsx: (
    <>
      <path d="M3.5 4h13v12h-13zM3.5 8h13M3.5 12h13M8 4v12M12.3 4v12" />
    </>
  ),
  email: (
    <>
      <path d="M3 5h14v10H3zM3 6l7 5 7-5" />
    </>
  ),
  audio: (
    <>
      <path d="M3.5 8.5v3M6.7 6v8M10 3.5v13M13.3 6.5v7M16.5 8.5v3" />
    </>
  ),
  video: (
    <>
      <path d="M3 5h10v10H3zM13 9l4-2.5v7L13 11" />
    </>
  ),
  html: (
    <>
      <circle cx="10" cy="10" r="6.7" />
      <path d="M3.5 10h13M10 3.3c-4 4-4 9.4 0 13.4M10 3.3c4 4 4 9.4 0 13.4" />
    </>
  ),
  text: (
    <>
      <path d="M5 3h10v14H5zM7.5 7h5M7.5 10h5M7.5 13h5" />
    </>
  ),
  archive: (
    <>
      <path d="M3 4h14v4H3zM4.2 8v8h11.6V8M8 11h4" />
    </>
  ),
};

/** A kind's sign; `other` for a kind that a memory added by itself. */
export function KindIcon({ kind, other = "text" }: { kind: string; other?: string }) {
  return (
    <svg className={styles.sign} viewBox="0 0 20 20" aria-hidden="true">
      {Object.hasOwn(SIGNS, kind) ? SIGNS[kind] : SIGNS[other]}
    </svg>
  );
}
