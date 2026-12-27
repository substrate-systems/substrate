import { rgba, type PointField } from "../engine";
import { blankTargets, clamp01, easeInOut, TAU } from "../math";
import { sticks } from "../sticks";
import type { Drawing } from "../types";

export type TimelineEvent = {
  /** Where it stands on the line, 0 to 1. */
  at: number;
  /** How high its stem is, 0 to 1. */
  height: number;
  name: string;
};

export type Timeline = Drawing & {
  /** The event that the end of the line asks for. */
  chosen: number;
  /** The event under the pointer, or -1. */
  hovered: number;
  /** Draws the way from the end back to the chosen event again; `at once` skips the drawing. */
  reach(atOnce?: boolean): void;
  /** The event at a place in the window, or -1. */
  hit(x: number, y: number): number;
};

/** The line below the canvas leaves this much room for the names of its parts. */
const FOOT = 34;

/**
 * Things told one after another along a line. The page's scroll runs along it; at its end a
 * question goes back to the one thing it is about.
 */
export function timeline(
  field: PointField,
  options: {
    element: HTMLElement;
    /** What stays on the screen while `sticksIn` scrolls; where it does not, the line is run. */
    stage: HTMLElement;
    sticksIn: HTMLElement;
    events: readonly TimelineEvent[];
    chosen: number;
    /** Names kept in view at the end of the line. */
    kept: readonly number[];
    /** The last event that the scroll has passed, or -1; not called after the end. */
    onReach: (index: number) => void;
    onEnd: (ended: boolean) => void;
  }
): Timeline {
  const { element, events } = options;
  const { phone } = field;
  let line = 0;
  let along = 0;
  let ended = false;
  let endedAt = 0;
  let passed = -2;
  let xs: number[] = [];
  let tops: number[] = [];
  let ats: number[] = [];
  const names = events.map(() => 0);

  const drawing: Timeline = {
    element,
    get sticksIn() {
      return sticks(options.stage) ? options.sticksIn : undefined;
    },
    chosen: options.chosen,
    hovered: -1,
    lay(width, height) {
      line = height - FOOT;
      const rest = field.count - events.length;
      ats = Array.from({ length: field.count }, (_, i) =>
        i < events.length ? events[i].at : (i - events.length) / (rest - 1)
      );
      xs = ats.map((at) => at * width);
      tops = events.map((event) => line - 30 - (line - (phone ? 46 : 58)) * event.height);
      const targets = blankTargets(field.count);
      targets.forEach((target, i) => {
        target.x = xs[i];
        target.y = line;
      });
      return { targets, links: [], reach: 1 };
    },
    live({ targets, time }) {
      const box = options.sticksIn.getBoundingClientRect();
      const { height: windowHeight } = field;
      const run = field.reduced || !drawing.sticksIn;
      const progress = phone
        ? clamp01((windowHeight * 0.62 - box.top) / (box.height - windowHeight * 0.38))
        : clamp01(-box.top / (box.height - windowHeight));
      along = run ? 1 : clamp01(progress / (phone ? 0.66 : 0.6));
      const end = run || progress > (phone ? 0.7 : 0.64);
      if (end !== ended) {
        ended = end;
        if (end) endedAt = time;
        else passed = -2;
        options.onEnd(end);
      }
      if (!end) {
        let last = -1;
        events.forEach((event, i) => {
          if (along >= event.at) last = i;
        });
        if (last !== passed) {
          passed = last;
          options.onReach(last);
        }
      }
      targets.forEach((target, i) => {
        const up = along >= ats[i];
        target.x = xs[i];
        if (i < events.length) {
          const chosen = ended && i === drawing.chosen;
          target.y = up ? tops[i] : line;
          target.radius = chosen ? 9.5 : i === drawing.hovered ? 8 : 6;
          target.alpha = up ? 1 : 0.25;
          target.lit = chosen || (!ended && up && along - ats[i] < 0.035) ? 1 : 0;
        } else {
          target.y = line;
          target.radius = 1.15;
          target.alpha = up ? 0.62 : 0.16;
        }
      });
      // The end of the line breathes.
      return ended;
    },
    under({ ctx, left, top, width, time }) {
      const { points, palette } = field;
      const base = top + line;
      ctx.lineWidth = 1.2;
      for (let i = 0; i < events.length; i++) {
        const point = points[i];
        if (base - point.y < 6) continue;
        const chosen = ended && i === drawing.chosen;
        ctx.strokeStyle = chosen ? rgba(palette.amber, 0.75) : rgba(palette.ink, 0.22);
        ctx.beginPath();
        ctx.moveTo(point.x, base);
        ctx.lineTo(point.x, point.y + point.radius);
        ctx.stroke();
      }
      const amber = rgba(palette.amber, 1);
      if (along > 0 && !ended) field.disc(left + along * width, base, 5.5, amber);
      if (!ended) return;
      const goal = points[drawing.chosen];
      const startX = left + width;
      const drawn = field.reduced ? 1 : easeInOut(clamp01((time - endedAt) / 1100));
      const peak = Math.min(goal.y - 34, top + 6);
      const x1 = startX - width * 0.03;
      const x2 = goal.x + (startX - goal.x) * 0.42;
      const y1 = peak - 30;
      const y2 = peak - (phone ? 30 : 64);
      ctx.strokeStyle = amber;
      ctx.lineWidth = 2.4;
      ctx.lineCap = "round";
      ctx.beginPath();
      for (let i = 0; i <= 70 * drawn; i++) {
        const s = i / 70;
        const m = 1 - s;
        const x = m * m * m * startX + 3 * m * m * s * x1 + 3 * m * s * s * x2 + s * s * s * goal.x;
        const y = m * m * m * base + 3 * m * m * s * y1 + 3 * m * s * s * y2 + s * s * s * goal.y;
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      }
      ctx.stroke();
      ctx.lineCap = "butt";
      const breath = field.reduced ? 1 : 1 + 0.12 * Math.sin(time * 0.004);
      ctx.fillStyle = rgba(palette.amber, 0.22);
      ctx.beginPath();
      ctx.arc(startX, base, 15 * breath, 0, TAU);
      ctx.fill();
      field.disc(startX, base, 7, amber);
    },
    over({ left, width }) {
      let settling = false;
      for (let i = 0; i < events.length; i++) {
        const point = field.points[i];
        const behind = along - ats[i];
        const chosen = i === drawing.chosen;
        const hovered = i === drawing.hovered;
        const keep =
          ended &&
          (chosen || hovered || (!phone && drawing.hovered < 0 && options.kept.includes(i)));
        const passing = !ended && behind >= 0 && behind < (phone ? 0.09 : 0.17);
        const goal = keep || passing ? 1 : 0;
        names[i] = field.reduced ? goal : names[i] + (goal - names[i]) * 0.12;
        if (Math.abs(goal - names[i]) > 0.02) settling = true;
        if (names[i] <= 0.03) continue;
        const x = Math.max(left + 46, Math.min(left + width - 60, point.x));
        field.label(
          events[i].name,
          x,
          point.y - point.radius - 12,
          names[i] * (chosen || hovered || !ended ? 1 : 0.72),
          { size: chosen && ended ? 17 : 15.5, strong: chosen && ended }
        );
      }
      return settling;
    },
    reach(atOnce) {
      endedAt = atOnce ? -1e9 : performance.now();
      field.wake();
    },
    hit(x, y) {
      let best = -1;
      let near = 900;
      const { points } = field;
      for (let i = 0; i < events.length; i++) {
        const distance = (points[i].x - x) ** 2 + (points[i].y - y) ** 2;
        if (distance < near) {
          near = distance;
          best = i;
        }
      }
      if (best >= 0) return best;
      // Anywhere on the stem counts too.
      const base = element.getBoundingClientRect().top + line;
      let beside = 26;
      for (let i = 0; i < events.length; i++) {
        const distance = Math.abs(points[i].x - x);
        if (distance < beside && y > points[i].y - 10 && y < base) {
          beside = distance;
          best = i;
        }
      }
      return best;
    },
  };
  return drawing;
}
