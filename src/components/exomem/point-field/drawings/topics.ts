import type { PointField } from "../engine";
import { blankTargets, clamp01, farthest, nearestLinks, seeded } from "../math";
import type { Drawing, Link } from "../types";
import { sticks } from "../sticks";
import { drift } from "./drift";

/** Four topics of four names each: the first name of a topic is its middle. */
const TOPICS = 4;
const NAMES = 4;
const NAMED = TOPICS * NAMES;

/** Places as shares of the window: a topic in each corner, around a card in the middle. */
const AROUND = [
  [
    [0.13, 0.2],
    [0.055, 0.34],
    [0.185, 0.37],
    [0.1, 0.49],
  ],
  [
    [0.87, 0.22],
    [0.945, 0.36],
    [0.815, 0.39],
    [0.9, 0.51],
  ],
  [
    [0.13, 0.66],
    [0.055, 0.79],
    [0.19, 0.81],
    [0.115, 0.92],
  ],
  [
    [0.87, 0.68],
    [0.95, 0.8],
    [0.81, 0.83],
    [0.89, 0.93],
  ],
];
/** Where there is no room beside the card, one topic at a time above it. */
const ABOVE = [
  [0.2, 0.115],
  [0.68, 0.085],
  [0.42, 0.215],
  [0.82, 0.2],
];

export type Topics = Drawing & {
  /** The names of each topic; an empty name is not drawn. */
  names: string[][];
  /** Which topics are kept, and so shown. */
  kept: boolean[];
  /** The topic that is being asked for, or -1. */
  lit: number;
  /** The topic shown where there is room for one. */
  shown: number;
  /** The first point of a topic. */
  pointOf(topic: number): number;
};

/** What was said becomes named points in a web, a topic at a time. */
export function topics(
  field: PointField,
  options: {
    element: HTMLElement;
    sticksIn: HTMLElement;
    /** The card that the points keep clear of. */
    card: HTMLElement;
    names: string[][];
    /** Below this window width the topics go above the card. */
    beside: number;
  }
): Topics {
  const wander = drift(field, NAMED);
  const narrow = () => field.width < options.beside;
  const drawing: Topics = {
    element: options.element,
    sticksIn: options.sticksIn,
    get away() {
      return !sticks(options.element);
    },
    pointerLights: true,
    names: options.names.map((names) => [...names]),
    kept: options.names.map(() => false),
    lit: -1,
    shown: 0,
    pointOf: (topic) => topic * NAMES,
    lay(width, height) {
      const random = seeded(11);
      const above = narrow();
      const card = options.card.getBoundingClientRect();
      const taken = above ? ABOVE : AROUND.flat();
      const targets = blankTargets(field.count);
      targets.forEach((target, i) => {
        if (i < NAMED) {
          const [x, y] = above ? ABOVE[i % NAMES] : AROUND[Math.floor(i / NAMES)][i % NAMES];
          target.x = x * width;
          target.y = y * height * (above && height < 700 ? 0.8 : 1);
          target.radius = i % NAMES ? 4.5 : 8;
          return;
        }
        const place = farthest(
          6,
          () => {
            const x = random.next() * width * 1.04 - width * 0.02;
            const y = above
              ? 34 + random.next() * (height * 0.31 - 34)
              : random.next() * height * 1.04 - height * 0.02;
            if (!above && x > card.left - 26 && x < card.right + 26) return null;
            // Room for a name under each named point.
            const onName = taken.some(
              ([nameX, nameY]) =>
                Math.abs(nameX * width - x) < 62 &&
                y - nameY * height > -16 &&
                y - nameY * height < 38
            );
            return onName ? null : [x, y];
          },
          targets,
          i,
          above ? NAMED : 0
        ) ?? [
          random.next() < 0.5 ? random.next() * width * 0.2 : width - random.next() * width * 0.2,
          random.next() * height,
        ];
        [target.x, target.y] = place;
        target.radius = 1.2 + random.next() * 1.9;
        target.alpha = above ? 0.2 : 0.3 + random.next() * 0.22;
      });
      // The named points get their own lines, so the web around them leaves them out.
      const places = targets.map((t, i) => (i < NAMED ? { x: -1e4 * i, y: -1e4 } : t));
      const links: Link[] = nearestLinks(places, field.count, above ? 56 : 105);
      for (let topic = 0; topic < TOPICS; topic++)
        for (let name = 1; name < NAMES; name++)
          links.push([topic * NAMES, topic * NAMES + name, 0.65]);
      return { targets, links, reach: above ? width * 0.7 : Math.max(170, width * 0.13) };
    },
    live({ targets, time }) {
      const above = narrow();
      for (let i = 0; i < NAMED; i++) {
        const topic = Math.floor(i / NAMES);
        const kept = drawing.kept[topic] && Boolean(drawing.names[topic][i % NAMES]);
        const lit = topic === drawing.lit;
        targets[i].alpha = kept && (!above || topic === drawing.shown) ? 1 : 0;
        targets[i].lit = kept && lit ? 1 : 0;
        targets[i].radius = (i % NAMES ? 4.5 : 8) * (lit ? 1.25 : 1);
      }
      return wander(targets, time);
    },
    over({ left, width }) {
      for (let i = 0; i < NAMED; i++) {
        const text = drawing.names[Math.floor(i / NAMES)][i % NAMES];
        if (!text) continue;
        const point = field.points[i];
        const alpha = clamp01(point.alpha * 1.4 - 0.4);
        if (alpha < 0.03) continue;
        const size = (i % NAMES ? 15 : 17.5) * (field.width > 1900 ? 1.15 : 1);
        const half = text.length * size * 0.29 + 8;
        const x = Math.max(left + half, Math.min(left + width - half, point.x));
        field.label(text, x, point.y + point.radius + size + 5, alpha, {
          size,
          strong: !(i % NAMES),
        });
      }
      return false;
    },
  };
  return drawing;
}
