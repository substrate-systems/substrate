import type { PointField } from "../engine";
import { blankTargets } from "../math";
import type { Drawing } from "../types";

/** A picture for the points to form: an icon's path in a 24 by 24 box, or a short word. */
export type Shape = { path: string } | { text: string };

export type ShapeDrawing = Drawing & {
  show(shape: Shape): void;
  /** Where a finger has moved the picture to. */
  offset: number;
  /** Brings the next picture in from the side that the finger came from. */
  arrive(direction: 1 | -1, moved: number): void;
};

type Dots = { places: [number, number][]; width: number; height: number };

/** Draws a shape small enough that each of its pixels gets a point. */
function dotsOf(shape: Shape, most: number, font: string, phone: boolean): Dots {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  let places: [number, number][] = [];
  for (let size = 46; size > 12; size--) {
    if ("text" in shape) {
      canvas.width = Math.ceil(shape.text.length * size * 0.62 * 0.602) + 3;
      canvas.height = Math.ceil(size * 0.84);
      ctx.font = `600 ${size * 0.62}px ${font}`;
      ctx.textBaseline = "middle";
      ctx.fillText(shape.text, 1, size * 0.42);
    } else {
      canvas.width = canvas.height = size;
      ctx.setTransform(size / 24, 0, 0, size / 24, 0, 0);
      ctx.lineWidth = phone ? 1.5 : 1.35;
      ctx.lineCap = ctx.lineJoin = "round";
      ctx.stroke(new Path2D(shape.path));
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    }
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    places = [];
    for (let y = 0; y < canvas.height; y++)
      for (let x = 0; x < canvas.width; x++)
        if (data[(y * canvas.width + x) * 4 + 3] > 125) places.push([x, y]);
    if (places.length <= most) break;
  }
  return { places, width: canvas.width, height: canvas.height };
}

/** The points draw a picture, and shake themselves into the next one. */
export function shape(
  field: PointField,
  options: { element: HTMLElement; first: Shape }
): ShapeDrawing {
  const { phone, count } = field;
  let shown = options.first;
  const drawing: ShapeDrawing = {
    element: options.element,
    solid: true,
    pointerLights: true,
    pointerPushes: true,
    offset: 0,
    shift: () => ({ x: drawing.offset, alpha: 1 }),
    lay(width, height) {
      const font = getComputedStyle(options.element).getPropertyValue("--font-mono-exo");
      const dots = dotsOf(shown, count - 6, font, phone);
      const unit = Math.min((width - 10) / dots.width, (height - 10) / dots.height);
      const left = "text" in shown ? 0 : (width - dots.width * unit) / 2;
      const top = (height - dots.height * unit) / 2;
      const { light } = field.palette;
      // Shuffled, so that neighbours in the picture do not travel side by side.
      const places = dots.places
        .map((place, i) => ({ place, order: Math.sin(i * 91.7) }))
        .sort((a, b) => a.order - b.order)
        .map(({ place }) => place);
      const targets = blankTargets(count);
      targets.forEach((target, i) => {
        const used = i < places.length;
        const [x, y] = places[used ? i : i % places.length] ?? [0, 0];
        target.x = left + (x + 0.5) * unit;
        target.y = top + (y + 0.5) * unit;
        target.radius = used ? unit * (light ? 0.41 : 0.36) : 0.5;
        target.alpha = used ? 1 : 0;
        target.lit = used && i % (light ? 17 : 23) === 0 ? 1 : 0;
      });
      return { targets, links: [], reach: 1 };
    },
    show(next) {
      shown = next;
      field.relay(drawing);
      if (field.shows(drawing)) field.scatter(26);
    },
    arrive(direction, moved) {
      if (field.reduced) return;
      const way = direction * Math.min(field.width * 0.9, Math.abs(moved) + field.width * 0.45);
      for (const point of field.points) {
        point.x += way;
        point.alpha *= 0.15;
        point.vx = -direction * 4;
      }
      field.wake();
    },
  };
  return drawing;
}
