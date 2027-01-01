import { rgb, type PointField } from "../engine";
import { blankTargets, TAU } from "../math";
import type { Drawing, Frame } from "../types";

/**
 * Every point of the page comes together in a mark made of dots. `dots` are its places in dot
 * steps, `lit` the row that is amber.
 */
export function assembledMark(
  field: PointField,
  options: {
    element: HTMLElement;
    dots: readonly (readonly [column: number, row: number])[];
    lit: number;
  }
): Drawing {
  const { dots } = options;
  const columns = Math.max(...dots.map(([column]) => column));
  const rows = Math.max(...dots.map(([, row]) => row));
  const each = field.count / dots.length;
  const filled = dots.map(() => 0);
  let unit = 0;
  let origin = { x: 0, y: 0 };

  const paint = ({ ctx, left, top }: Omit<Frame, "targets">) => {
    const { palette } = field;
    const arrived = dots.map(() => 0);
    const reach = (unit * 0.5) ** 2;
    const centres = dots.map(([column, row]) => ({
      x: left + origin.x + column * unit,
      y: top + origin.y + row * unit,
    }));
    field.points.forEach((point, i) => {
      const centre = centres[i % dots.length];
      if ((point.x - centre.x) ** 2 + (point.y - centre.y) ** 2 < reach) arrived[i % dots.length]++;
    });
    let settling = false;
    dots.forEach(([, row], i) => {
      const share = arrived[i] / each;
      const goal = share > 0.93 ? 1 : share * 0.9;
      const speed = field.reduced ? 1 : goal > filled[i] ? 0.16 : 0.24;
      filled[i] += (goal - filled[i]) * speed;
      if (Math.abs(goal - filled[i]) > 0.01) settling = true;
      const { x, y } = centres[i];
      const radius =
        unit *
        0.4231 *
        Math.sqrt(Math.max(0, filled[i])) *
        (1 + 0.13 * field.push(x, y, unit * 2.4));
      if (radius < 0.6) return;
      ctx.fillStyle = rgb(row === options.lit ? palette.gold : palette.ink);
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, TAU);
      ctx.fill();
    });
    return settling;
  };

  return {
    element: options.element,
    solid: true,
    pointerPushes: true,
    lay(width, height) {
      unit = Math.min(height / (rows + 0.9), width / (columns + 1.4));
      origin = { x: (width - columns * unit) / 2, y: (height - rows * unit) / 2 };
      const targets = blankTargets(field.count);
      targets.forEach((target, i) => {
        const [column, row] = dots[i % dots.length];
        const angle = i * 2.39996;
        const out = unit * 0.12 * Math.sqrt((i * 0.618) % 1);
        target.x = origin.x + column * unit + Math.cos(angle) * out;
        target.y = origin.y + row * unit + Math.sin(angle) * out;
        target.radius = unit * 0.085;
        target.alpha = 1;
        target.lit = row === options.lit ? 1 : 0;
      });
      return { targets, links: [], reach: 1 };
    },
    hold(index) {
      const [column, row] = dots[index % dots.length];
      return row * 85 + column * 55 + (Math.floor(index / dots.length) / each) * 620;
    },
    over: paint,
    // The dots let go of the points slowly, also after another drawing has taken them.
    leave(frame) {
      if (!filled.some((share) => share > 0.02)) return false;
      paint(frame);
      return true;
    },
  };
}
