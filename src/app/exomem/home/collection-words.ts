import type { Field, Filter, Measure, Step } from "./collection-view";
import { fieldWord, isDay } from "./collection-view";
import { count } from "./home-format";

const LOCALE = "en-GB";
const dayFormat = (options: Intl.DateTimeFormatOptions, day: string) =>
  new Intl.DateTimeFormat(LOCALE, { ...options, timeZone: "UTC" }).format(
    new Date(`${day}T00:00:00Z`)
  );

/** "5 July 2026", or "5 Jul 2026" where there is little room. */
export const wholeDay = (day: string, month: "short" | "long" = "long"): string =>
  isDay(day) ? dayFormat({ day: "numeric", month, year: "numeric" }, day) : day;

/** A step of time as an axis names it: "2026", "Jul 2026" or "5 Jul 2026". */
export function stepWord(day: string, step: Step, month: "short" | "long" = "short"): string {
  if (step === "year") return day.slice(0, 4);
  return dayFormat({ ...(step !== "month" && { day: "numeric" }), month, year: "numeric" }, day);
}

/** A number as it is saved: a dose of 0.125 is not 0.13. */
export const numberWord = (value: number): string =>
  new Intl.NumberFormat(LOCALE, { maximumSignificantDigits: 15 }).format(value);
/** An average, which has no exact digits of its own. */
export const averageWord = (value: number): string =>
  new Intl.NumberFormat(LOCALE, {
    maximumFractionDigits: 2,
    minimumSignificantDigits: 1,
    maximumSignificantDigits: 3,
    roundingPriority: "morePrecision",
  }).format(value);

/** "in_use" is "In use". Every other word stays as it is: "O-", "3-5" and "mm" mean what they say. */
const fixedWord = (word: string): string =>
  /^(?=.{3})\p{Ll}+(?:_\p{Ll}+)*$/u.test(word)
    ? word.charAt(0).toUpperCase() + word.slice(1).replaceAll("_", " ")
    : word;

/** "[[People/Ada Example|Ada]]" is "Ada". */
const linked = (text: string) =>
  text.replace(/^\[\[([^\]]+)\]\]$/, (_all, inner: string) => {
    const [page, name] = inner.split("|");
    return name ?? page.split("/").at(-1)!;
  });

/**
 * A value as a person reads it. A time stands as it was written, so that its day is the one that a
 * range or a chart counts it under. Only a time in UTC, which names no place, moves to the reader's
 * own clock. What does not fit its field is shown as written.
 */
export function valueWord(
  value: unknown,
  field?: Pick<Field, "type" | "unit">,
  { short = false, timeZone }: { short?: boolean; timeZone?: string } = {}
): string {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") {
    // A whole number can be a year or a number of a model, so it gets no commas by itself.
    const word =
      field?.type === "integer" && value >= 1000 && value < 3000
        ? String(value)
        : numberWord(value);
    return field?.unit ? `${word} ${field.unit}` : word;
  }
  if (Array.isArray(value))
    return value.every((part) => typeof part !== "object" || part === null)
      ? value.map((part) => valueWord(part)).join(", ")
      : `${count(value.length)} ${value.length === 1 ? "part" : "parts"}`;
  if (typeof value === "object") return JSON.stringify(value);
  const text = String(value);
  if (field?.type === "date" || field?.type === "datetime") {
    const month = short ? "short" : "long";
    if (isDay(text)) return wholeDay(text, month);
    const time = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(text);
    if (!time || !isDay(time[1])) return text;
    const zone = /(?:Z|[+-]\d{2}:?\d{2})$/.exec(text)?.[0];
    const utc = zone && /^(?:Z|[+-]00:?00)$/.test(zone) && !Number.isNaN(Date.parse(text));
    if (!utc) {
      const place = zone && !short ? ` (UTC${zone})` : "";
      return `${wholeDay(time[1], month)}, ${time[2]}${place}`;
    }
    return new Intl.DateTimeFormat(LOCALE, {
      day: "numeric",
      month,
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone,
    })
      .format(Date.parse(text))
      .replace(" at ", ", ");
  }
  if (field?.type === "enum") return fixedWord(text);
  return linked(text);
}

/**
 * Values beside each other, where no value is "Empty". Where two would read the same, as "hall" and
 * "Hall", both stay as saved, and beside a saved "Empty" the group without a value is "No value".
 */
export function valueWords(
  values: readonly unknown[],
  field: Pick<Field, "type" | "unit">
): string[] {
  const words = values.map((value) => valueWord(value, field) || "Empty");
  return words.map((word, place) => {
    if (!words.some((other, at) => at !== place && other === word)) return word;
    const value = values[place];
    if (value !== null && value !== undefined && value !== "") return String(value);
    return values.includes("Empty") ? "No value" : "Empty";
  });
}

/** A filter as the chip that takes it away says it. */
export function filterWord(filter: Filter, field?: Field): string {
  const name = fieldWord(filter.field);
  if (filter.op === "missing") return `${name} is empty`;
  const value = valueWord(filter.value, field);
  return {
    eq: `${name} is ${value}`,
    icontains: `${name} has “${value}”`,
    gte: `${name} from ${value}`,
    lte: `${name} up to ${value}`,
  }[filter.op];
}

export function measureWord(measure: Measure): string {
  if (measure.op === "count") return "Number of items";
  const field = fieldWord(measure.field).toLowerCase();
  return { sum: "Sum of", avg: "Average", min: "Lowest", max: "Highest" }[measure.op] + ` ${field}`;
}

export const itemsWord = (number: number): string =>
  `${count(number)} ${number === 1 ? "item" : "items"}`;
