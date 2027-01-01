/** Where a chart draws its numbers. Each number that it has is drawn, also one below zero or alone. */

/**
 * Where zero stands, and each bar's start and length, all in parts of a hundred of the room that
 * the bars have. A number below zero goes the other way from the same line.
 */
export function barsOf(values: readonly (number | null)[]) {
  const least = values.reduce<number>((low, value) => Math.min(low, value ?? 0), 0);
  const most = values.reduce<number>((top, value) => Math.max(top, value ?? 0), 0);
  const part = (value: number) => (value / (most - least || 1)) * 100;
  return {
    zero: part(0 - least),
    bars: values.map((value) => {
      // The smallest number still shows.
      const long = value ? Math.max(part(Math.abs(value)), 0.6) : 0;
      return { from: Math.max(0, part(0 - least) - (value && value < 0 ? long : 0)), long };
    }),
  };
}

/**
 * The parts of the line between the steps that have no number, and a point for each number that
 * stands alone: a line needs two neighbours.
 */
export function strokes(
  values: readonly (number | null)[],
  x: (place: number) => number,
  y: (value: number) => number
): { line: string; points: string } {
  let [line, points] = ["", ""];
  values.forEach((value, place) => {
    if (value === null) return;
    const [before, after] = [values[place - 1] ?? null, values[place + 1] ?? null];
    const spot = `${x(place).toFixed(1)} ${y(value).toFixed(1)}`;
    if (before !== null) line += `L${spot}`;
    else if (after !== null) line += `M${spot}`;
    else points += `M${spot}h0.01`;
  });
  return { line, points };
}
