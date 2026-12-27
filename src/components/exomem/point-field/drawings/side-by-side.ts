import type { PointField } from "../engine";
import { blankTargets, clamp01, nearestLinks, seeded } from "../math";
import type { Drawing, Shift } from "../types";

/** The named points of the web, as shares of its box: the first is the middle one. */
const NAMED = [
  [0.5, 0.44],
  [0.24, 0.24],
  [0.79, 0.3],
  [0.7, 0.8],
];

export type SideBySide = Drawing & {
  /** Names the web, the middle one first, pours the heap again and lights the lines. */
  again(names: readonly string[]): void;
};

/** The same things twice: a heap where nothing is joined, and a web where everything is. */
export function sideBySide(
  field: PointField,
  options: {
    element: HTMLElement;
    /** Where the heap and the web go; both sit in a card that can be swiped. */
    heap: HTMLElement;
    web: HTMLElement;
    heapLabel: string;
    names: readonly string[];
    shift: () => Shift;
  }
): SideBySide {
  const { element } = options;
  const heapCount = field.phone ? 84 : 150;
  const webCount = field.phone ? 70 : 120;
  let { names } = options;
  let heap = { x: 0, y: 0, width: 0, height: 0 };

  /** A box relative to the drawing, without the way that a finger has moved it. */
  const measure = (box: HTMLElement) => {
    const own = element.getBoundingClientRect();
    const rect = box.getBoundingClientRect();
    return {
      x: rect.left - own.left - options.shift().x,
      y: rect.top - own.top,
      width: rect.width,
      height: rect.height,
    };
  };

  const drawing: SideBySide = {
    element,
    shift: options.shift,
    lay(width, height) {
      const random = seeded(17);
      heap = measure(options.heap);
      const web = measure(options.web);
      const targets = blankTargets(field.count);
      targets.forEach((target, i) => {
        if (i < heapCount) {
          const across = random.spread() * 0.9;
          target.x = heap.x + heap.width * (0.5 + across * 0.46);
          target.y =
            heap.y +
            heap.height -
            8 -
            random.next() * heap.height * 0.42 * Math.exp(-across * across * 5);
          target.radius = 1.1 + random.next() * 1.5;
          target.alpha = 0.34;
        } else if (i < heapCount + webCount) {
          const name = i - heapCount;
          if (name < NAMED.length) {
            target.x = web.x + web.width * NAMED[name][0];
            target.y = web.y + web.height * NAMED[name][1];
            target.radius = name ? 5 : 8.5;
            target.alpha = 1;
            target.lit = name ? 0 : 1;
          } else {
            target.x = web.x + web.width * (0.03 + 0.94 * random.next());
            target.y = web.y + web.height * (0.04 + 0.94 * random.next());
            target.radius = 1.1 + random.next() * 1.6;
            target.alpha = 0.42;
          }
        } else {
          // The rest wait outside the window.
          target.x = i % 2 ? -30 - random.next() * 120 : width + 30 + random.next() * 120;
          target.y = random.next() * height;
          target.radius = 1.3;
          target.alpha = field.phone ? 0 : 0.28;
        }
      });
      const places = targets.map((t, i) => (i < heapCount ? { x: -1e4 * i, y: -1e4 } : t));
      return {
        targets,
        links: [
          ...nearestLinks(places, heapCount + webCount, web.width * 0.17, 0.28),
          ...[1, 2, 3].map((name) => [heapCount, heapCount + name, 0.6] as const),
        ],
        reach: web.width * 0.5,
      };
    },
    over({ left, top }) {
      field.label(
        options.heapLabel,
        left + heap.x + heap.width / 2,
        top + heap.y + heap.height * 0.4,
        0.55
      );
      names.forEach((name, i) => {
        const point = field.points[heapCount + i];
        field.label(name, point.x, point.y + point.radius + 19, clamp01(point.alpha * 1.2 - 0.2), {
          size: i ? 15 : 17,
          strong: !i,
        });
      });
      return false;
    },
    again(nextNames) {
      names = nextNames;
      if (!field.shows(drawing)) return;
      const own = element.getBoundingClientRect();
      const left = own.left + options.shift().x;
      const { next } = seeded(1 + Math.floor(performance.now()));
      if (!field.reduced)
        for (const point of field.points.slice(0, heapCount)) {
          point.x = left + heap.x + heap.width * (0.18 + 0.64 * next());
          point.y = own.top + heap.y + next() * 30;
          point.vy = 0;
          point.alpha = 0.95;
        }
      field.pulse(
        [1, 2, 3].map((name) => [heapCount, heapCount + name] as const),
        { gap: 170, duration: 480, stay: 2200 }
      );
    },
  };
  return drawing;
}
