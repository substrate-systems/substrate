import type { PointField } from "../engine";
import { blankTargets, nearestLinks, seeded } from "../math";
import type { Drawing } from "../types";

/** Out of the way: a quiet web in the side margins, for parts of a page without a drawing. */
export function edges(field: PointField): Drawing {
  return {
    element: null,
    lay(width, height) {
      const random = seeded(31);
      const shown = field.phone ? 60 : 130;
      const margin = Math.max(22, field.sideMargin - (field.phone ? 0 : 16));
      const targets = blankTargets(field.count);
      targets.forEach((target, i) => {
        const inset = random.next() ** 1.4 * margin;
        target.x = i % 2 ? inset : width - inset;
        target.y = random.next() * height;
        target.radius = 1 + random.next() * 1.7;
        target.alpha = i < shown ? (field.phone ? 0.14 : 0.34) : 0;
      });
      return { targets, links: nearestLinks(targets, shown, 150, 0.3, 1), reach: 150 };
    },
  };
}
