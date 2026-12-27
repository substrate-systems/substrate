import type { PointField } from "../engine";
import { blankTargets, farthest, nearestLinks, seeded } from "../math";
import type { Drawing } from "../types";
import { drift } from "./drift";

/**
 * A loose web around a block of text: open in the middle on a wide window, faint behind the text
 * on a phone.
 */
export function looseWeb(
  field: PointField,
  options: {
    element: HTMLElement;
    /** What the points keep away from on a wide window. */
    clear: () => Iterable<Element>;
  }
): Drawing {
  const wander = drift(field);
  return {
    element: options.element,
    pointerLights: true,
    lay(width, height) {
      const random = seeded(5);
      const { phone } = field;
      const own = options.element.getBoundingClientRect();
      const blocked = [...options.clear()].map((element) => {
        // The text itself, not its box: a heading's box is as wide as the page.
        const range = document.createRange();
        range.selectNodeContents(element);
        const box = range.getBoundingClientRect();
        return {
          left: box.left - own.left - 34,
          top: box.top - own.top - 22,
          right: box.right - own.left + 34,
          bottom: box.bottom - own.top + 22,
        };
      });
      const targets = blankTargets(field.count);
      targets.forEach((target, i) => {
        const place = farthest(
          7,
          () => {
            const x = random.next() * width * 1.04 - width * 0.02;
            const y = random.next() * (field.height * 1.02) - 20;
            if (phone) return [x, y];
            const covered = blocked.some(
              (box) => x > box.left && x < box.right && y > box.top && y < box.bottom
            );
            const fromMiddle = Math.hypot(
              (x - width / 2) / (width * 0.42),
              (y - height * 0.5) / (height * 0.62)
            );
            return covered || fromMiddle < 0.72 ? null : [x, y];
          },
          targets,
          i
        ) ?? [
          random.next() < 0.5 ? random.next() * width * 0.1 : width - random.next() * width * 0.1,
          random.next() * height,
        ];
        [target.x, target.y] = place;
        target.radius = 1.2 + random.next() * 2;
        target.alpha = phone ? 0.13 : 0.34 + random.next() * 0.24;
      });
      return {
        targets,
        links: nearestLinks(targets, field.count, phone ? 64 : 110),
        reach: phone ? 90 : 170,
      };
    },
    live: ({ targets, time }) => wander(targets, time),
  };
}
