import type { Link, Target } from "./types";

export const TAU = Math.PI * 2;

export const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

export const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

export type Random = {
  /** 0 to 1. */
  next(): number;
  /** Around 0, mostly within half a unit. */
  spread(): number;
};

/** The same sequence for the same seed, so a drawing looks the same on every visit. */
export function seeded(seed: number): Random {
  let state = seed;
  const next = () => (state = (state * 16807) % 2147483647) / 2147483647;
  return { next, spread: () => (next() + next() + next() - 1.5) / 1.5 };
}

export function blankTargets(count: number): Target[] {
  return Array.from({ length: count }, () => ({ x: 0, y: 0, radius: 1.5, alpha: 0, lit: 0 }));
}

/** Joins each of the first `count` places to its nearest neighbours within `reach`. */
export function nearestLinks(
  places: readonly { x: number; y: number }[],
  count: number,
  reach: number,
  weight = 0.3,
  each = 2
): Link[] {
  const links: Link[] = [];
  const limit = reach * reach;
  for (let i = 0; i < count; i++) {
    const near: [number, number][] = [];
    for (let j = 0; j < count; j++) {
      if (j === i) continue;
      const distance = (places[i].x - places[j].x) ** 2 + (places[i].y - places[j].y) ** 2;
      if (distance < limit) near.push([distance, j]);
    }
    near.sort((a, b) => a[0] - b[0]);
    for (const [, j] of near.slice(0, each)) links.push([Math.min(i, j), Math.max(i, j), weight]);
  }
  return links;
}

/**
 * Tries `tries` places and keeps the one farthest from the points already set, which are
 * `placed[from]` up to `placed[to - 1]`.
 */
export function farthest(
  tries: number,
  propose: () => [number, number] | null,
  placed: readonly { x: number; y: number }[],
  to: number,
  from = 0
): [number, number] | null {
  let best: [number, number] | null = null;
  let bestDistance = -1;
  for (let t = 0; t < tries; t++) {
    const place = propose();
    if (!place) continue;
    let distance = 1e9;
    for (let j = from; j < to; j++)
      distance = Math.min(distance, (placed[j].x - place[0]) ** 2 + (placed[j].y - place[1]) ** 2);
    if (distance > bestDistance) {
      bestDistance = distance;
      best = place;
    }
  }
  return best;
}
