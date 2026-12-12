"use client";

import { useMemo } from "react";
import { encode } from "uqr";
import styles from "./factors.module.css";

/**
 * A QR code drawn as one SVG path. Dark modules on a light square in both themes: many phone
 * scanners cannot read a code drawn light on dark, so the square keeps its paper colour.
 */
export function QrCode({ value, label }: { value: string; label: string }) {
  const { size, path } = useMemo(() => {
    // Medium error correction: an otpauth URI stays small, and a phone camera tolerates glare.
    const { data, size: modules } = encode(value, { ecc: "M", border: 2 });
    let d = "";
    data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`;
      })
    );
    return { size: modules, path: d };
  }, [value]);
  return (
    <svg
      className={styles.qr}
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect className={styles.qrPaper} width={size} height={size} />
      <path className={styles.qrInk} d={path} />
    </svg>
  );
}
