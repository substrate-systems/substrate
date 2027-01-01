import { FULL, FULL_ROW } from "./dot-e";

/** The Dot E, cropped to its dots, in the ink around it: for a line of text or a small tile. */
export function DotE({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="11.4 6.2 25.2 35.6" fill="currentColor" aria-hidden="true">
      {FULL.map(([x, y], index) => (
        <circle
          key={index}
          cx={x}
          cy={y}
          r="2.2"
          fill={FULL_ROW.includes(index) ? "var(--exo-amber)" : undefined}
        />
      ))}
    </svg>
  );
}
