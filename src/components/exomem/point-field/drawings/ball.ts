import type { PointField } from "../engine";
import { blankTargets, clamp01, seeded, TAU } from "../math";
import type { Drawing, Link } from "../types";

export type BallNode = {
  name: string;
  /** Its place on the ball, each from about -1 to 1. */
  place: readonly [x: number, y: number, z: number];
  size: number;
};

export type Ball = Drawing & {
  /** The point under the pointer, or the one that was picked; -1 for none. */
  focus: number;
  /** The points of the question that is being answered. */
  answer: ReadonlySet<number>;
  /** Turns until this side is in front; null lets the ball drift on. */
  face(side: { x: number; z: number } | null): void;
  /** Follows a finger. */
  grab(): void;
  turn(dx: number, dy: number): void;
  drop(): void;
  hit(x: number, y: number): number;
};

/** Names on a ball that turns, joined where they belong together. */
export function ball(
  field: PointField,
  options: {
    element: HTMLElement;
    nodes: readonly BallNode[];
    links: readonly (readonly [number, number])[];
    onEnter: () => void;
  }
): Ball {
  const { nodes, links } = options;
  const { phone } = field;
  let places: [number, number, number][] = [];
  let depths: number[] = [];
  let size = { width: 0, height: 0 };
  let around = 0;
  let tilt = 0.12;
  let speed = 0;
  let facing: number | null = null;
  let held: { around: number; tilt: number } | null = null;
  const names = nodes.map(() => 0);

  const asked = () => drawing.focus >= 0 || drawing.answer.size > 0;
  const lights = (i: number) =>
    drawing.focus >= 0
      ? i === drawing.focus ||
        links.some(([a, b]) => (a === drawing.focus && b === i) || (b === drawing.focus && a === i))
      : drawing.answer.has(i);

  const drawing: Ball = {
    element: options.element,
    spring: { pull: 0.13, damping: 0.62 },
    firstOnTop: true,
    focus: -1,
    answer: new Set(),
    enter: options.onEnter,
    lineLight: (a, b) =>
      drawing.focus < 0 || a === drawing.focus || b === drawing.focus ? 1 : 0.22,
    lay(width, height) {
      size = { width, height };
      const random = seeded(23);
      const joined: Link[] = links.map(([a, b]) => [a, b, 0.55]);
      places = [];
      for (let i = 0; i < field.count; i++) {
        if (i < nodes.length) places.push([...nodes[i].place]);
        else if (i < field.count * 0.62) {
          const [x, y, z] = nodes[i % nodes.length].place;
          places.push([
            x + random.spread() * 0.55,
            y + random.spread() * 0.5,
            z + random.spread() * 0.55,
          ]);
        } else {
          const up = random.next() * 2 - 1;
          const turn = random.next() * TAU;
          const ring = Math.sqrt(1 - up * up);
          const out = 0.75 + random.next() * 0.75;
          places.push([
            out * ring * Math.cos(turn) * 1.3,
            out * up * 0.95,
            out * ring * Math.sin(turn),
          ]);
        }
        let nearest = 0;
        let distance = 1e9;
        for (let j = 0; j < i; j++) {
          const d =
            (places[i][0] - places[j][0]) ** 2 +
            (places[i][1] - places[j][1]) ** 2 +
            (places[i][2] - places[j][2]) ** 2;
          if (d < distance) {
            distance = d;
            nearest = j;
          }
        }
        if (distance < 0.12) joined.push([nearest, i, 0.2]);
      }
      depths = places.map(() => 0);
      return { targets: blankTargets(field.count), links: joined, reach: width };
    },
    live({ targets }) {
      const { width, height } = size;
      const wide = Math.min(width * (phone ? 0.4 : 0.3), height * 0.62);
      const high = height * (phone ? 0.285 : 0.36);
      const middle = height * (phone ? 0.415 : 0.43);
      if (!held && !field.reduced) {
        if (facing !== null) {
          const left = ((((facing - around) % TAU) + TAU * 1.5) % TAU) - Math.PI;
          around += left * 0.045;
        } else {
          around += speed + 0.0011;
          speed *= 0.95;
        }
      } else if (!held && facing !== null) around = facing;
      const [cos, sin] = [Math.cos(around), Math.sin(around)];
      const [cosTilt, sinTilt] = [Math.cos(tilt), Math.sin(tilt)];
      const dimmed = asked();
      places.forEach(([px, py, pz], i) => {
        const x = px * cos + pz * sin;
        const back = -px * sin + pz * cos;
        const y = py * cosTilt - back * sinTilt;
        const z = back * cosTilt + py * sinTilt;
        const near = 1 / (1.55 - z * 0.42);
        const node = i < nodes.length;
        const target = targets[i];
        depths[i] = z;
        target.x = width / 2 + x * wide * near * 1.35;
        target.y = middle + y * high * near * 1.35;
        target.radius =
          (node
            ? nodes[i].size * (i === drawing.focus ? 1.45 : 1)
            : 1.5 + field.points[i].seed * 1.5) *
          near *
          0.95;
        target.alpha = clamp01((node ? 0.62 : 0.3) + z * 0.34);
        if (dimmed) target.alpha *= lights(i) ? 1.5 : 0.42;
        // On a phone the web fades before it reaches the text above and below.
        if (phone && !node)
          target.alpha *= clamp01((target.y - 10) / 44) * clamp01((height - 86 - target.y) / 52);
      });
      return true;
    },
    over() {
      const { points } = field;
      const dimmed = asked();
      const order = nodes
        .map((node, i) => ({
          i,
          rank: depths[i] + (dimmed && lights(i) ? 9 : 0) + node.size * 0.05,
        }))
        .sort((a, b) => b.rank - a.rank);
      const taken: [number, number, number, number][] = [];
      let settling = false;
      for (const { i } of order) {
        const { name, size: nodeSize } = nodes[i];
        const point = points[i];
        const textSize = Math.min(
          phone ? 16 : 20,
          (nodeSize > 7 ? 17 : 14.5) * (1 + depths[i] * 0.12)
        );
        const half = (name.length * textSize * 0.54) / 2 + 6;
        const y = point.y - point.radius - 10;
        const box = [point.x - half, y - textSize, point.x + half, y + 5] as const;
        const free =
          !taken.some(
            (other) =>
              box[0] < other[2] && box[2] > other[0] && box[1] < other[3] && box[3] > other[1]
          ) &&
          point.x > half &&
          point.x < field.width - half;
        const lit = lights(i);
        const shown = free && (!dimmed || lit);
        if (shown) taken.push([...box]);
        const goal = shown ? clamp01(0.45 + depths[i] * 0.5 + (lit ? 1 : 0)) : 0;
        names[i] = field.reduced ? goal : names[i] + (goal - names[i]) * 0.12;
        if (Math.abs(goal - names[i]) > 0.02) settling = true;
        field.label(name, point.x, y, names[i], { size: textSize, strong: nodeSize > 7 });
      }
      return settling;
    },
    face(side) {
      facing = side && -Math.atan2(side.x, side.z);
      field.wake();
    },
    grab() {
      held = { around, tilt };
      speed = 0;
    },
    turn(dx, dy) {
      if (!held) return;
      facing = null;
      speed = (held.around + dx * 0.0052 - around) * 0.6;
      around = held.around + dx * 0.0052;
      tilt = Math.max(-0.5, Math.min(0.6, held.tilt - dy * 0.002));
      field.wake();
    },
    drop() {
      held = null;
      field.wake();
    },
    hit(x, y) {
      let best = -1;
      let nearest = 1200;
      nodes.forEach((node, i) => {
        const point = field.points[i];
        const beside = names[i] > 0.3 ? node.name.length * 4.2 : 0;
        const dx = Math.max(0, Math.abs(point.x - x) - (y < point.y - 4 ? beside : 0));
        const dy = Math.min((point.y - y) ** 2, (point.y - 18 - y) ** 2);
        const distance = dx * dx + dy + (depths[i] < -0.2 ? 500 : 0);
        if (distance < nearest) {
          nearest = distance;
          best = i;
        }
      });
      return best;
    },
  };
  return drawing;
}
