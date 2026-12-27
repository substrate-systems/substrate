import type { PointField } from "../engine";
import type { Target } from "../types";

/** Lets the points of a loose web wander a few pixels around their places, from `first` on. */
export function drift(field: PointField, first = 0) {
  let places: { targets: Target[]; x: number[]; y: number[] } | null = null;
  return (targets: Target[], time: number) => {
    if (field.reduced) return false;
    if (places?.targets !== targets)
      places = { targets, x: targets.map((t) => t.x), y: targets.map((t) => t.y) };
    for (let i = first; i < targets.length; i++) {
      targets[i].x = places.x[i] + Math.sin(time * 0.00035 + i * 1.7) * 5;
      targets[i].y = places.y[i] + Math.cos(time * 0.0003 + i * 2.3) * 5;
    }
    return true;
  };
}
