import type { PointField } from "../engine";
import { blankTargets, nearestLinks, seeded } from "../math";
import type { Drawing, Layout } from "../types";

/** How many points the web in the margins takes; they are the first ones. */
export const webSize = (field: PointField) => (field.phone ? 60 : 130);

/** Out of the way: a quiet web in the side margins of a window of this size. */
export function marginWeb(field: PointField, width: number, height: number): Layout {
  const random = seeded(31);
  const shown = webSize(field);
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
}

/** For the parts of a page without a drawing. */
export const edges = (field: PointField): Drawing => ({
  element: null,
  lay: (width, height) => marginWeb(field, width, height),
});
