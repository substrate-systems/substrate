// How Home writes numbers, sizes and times. Every value is formatted when the page
// renders, in the reader's time zone (the browser's, unless a test passes one).
// The formats are the Home board's: en-GB dates ("31 October", "13 Oct, 14:20") and
// its "2 minutes ago" wording.

const LOCALE = "en-GB";

export type Clock = {
  /** The reader's current time, in ms. */
  now: number;
  /** An IANA zone; undefined means the browser's own. */
  timeZone?: string;
};

function format(iso: string, options: Intl.DateTimeFormatOptions, timeZone?: string): string {
  return new Intl.DateTimeFormat(LOCALE, { ...options, timeZone }).format(new Date(iso));
}

/**
 * "26 Nov", and "26 Nov 2025" when the year is not the reader's current one. The
 * date has no time of day, so it is read as that calendar date in every zone. A day that
 * stands alone has its month written out.
 */
export function releaseDay(date: string, clock: Clock, month: "short" | "long" = "short"): string {
  const day = new Date(`${date}T00:00:00Z`);
  const thisYear = new Intl.DateTimeFormat(LOCALE, {
    year: "numeric",
    timeZone: clock.timeZone,
  }).format(clock.now);
  const sameYear = day.getUTCFullYear() === Number(thisYear);
  return new Intl.DateTimeFormat(LOCALE, {
    day: "numeric",
    month,
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: "UTC",
  }).format(day);
}

/** "14:02": the time Home read something. */
export function hourMinute(ms: number, timeZone?: string): string {
  return new Intl.DateTimeFormat(LOCALE, { hour: "2-digit", minute: "2-digit", timeZone }).format(
    ms
  );
}

/** "31 October" */
export function dayMonth(iso: string, timeZone?: string): string {
  return format(iso, { day: "numeric", month: "long" }, timeZone);
}

/** "31 October 2027", for a date that can be a year away. */
export function dayMonthYear(iso: string, timeZone?: string): string {
  return format(iso, { day: "numeric", month: "long", year: "numeric" }, timeZone);
}

/** "today", "yesterday" or "31 October": the reader's calendar day, in their zone. */
export function dayWord(iso: string, clock: Clock): string {
  const behind =
    calendarDay(clock.now, clock.timeZone) - calendarDay(Date.parse(iso), clock.timeZone);
  // A time a little ahead of a slow browser clock is still today.
  if (behind <= 0) return "today";
  if (behind === 1) return "yesterday";
  return dayMonth(iso, clock.timeZone);
}

// Days since 1970 of the calendar date that `ms` falls on in the zone.
function calendarDay(ms: number, timeZone?: string): number {
  const parts = new Intl.DateTimeFormat(LOCALE, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    timeZone,
  }).formatToParts(ms);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)!.value);
  return Date.UTC(part("year"), part("month") - 1, part("day")) / 86_400_000;
}

/** "13 October at 14:20" */
export function dayMonthTime(iso: string, timeZone?: string): string {
  return format(
    iso,
    { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" },
    timeZone
  );
}

/** "13 Oct, 14:20" */
export function shortDateTime(iso: string, timeZone?: string): string {
  return format(
    iso,
    { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" },
    timeZone
  );
}

/** "11,402" */
export function count(value: number): string {
  return new Intl.NumberFormat(LOCALE).format(value);
}

/** Several things in one sentence: "one, two and three". */
export function list(things: readonly string[]): string {
  return new Intl.ListFormat(LOCALE).format(things);
}

/** "1 file", "1,204 files". */
export function filesWord(value: number): string {
  return `${count(value)} file${value === 1 ? "" : "s"}`;
}

/** Bytes as decimal gigabytes with one decimal at most: "1.2", "10.7". */
export function gigabytes(bytes: number): string {
  return new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 1 }).format(bytes / 1e9);
}

// ECMA-402's sanctioned byte units in decimal steps, matching the decimal gigabytes above.
const SIZE_UNITS = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte", "petabyte"] as const;

/** A byte count in the largest decimal unit below 1,000: "512 bytes", "170 kB", "5.6 GB". */
export function byteSize(bytes: number): string {
  let unit = 0;
  let value = bytes;
  while (value >= 1000 && unit < SIZE_UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return new Intl.NumberFormat(LOCALE, {
    style: "unit",
    unit: SIZE_UNITS[unit],
    // "0 bytes" and "1 byte" read better than the short form's "0 byte".
    unitDisplay: unit === 0 ? "long" : "short",
    maximumFractionDigits: unit === 0 ? 0 : 1,
  }).format(value);
}

/** The status line's wording: "just now", "2 minutes ago", "3 h ago". */
export function ago(iso: string, now: number): string {
  const minutes = Math.floor(Math.max(0, now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  return `${Math.round(minutes / 60)} h ago`;
}

/** The live line's wording: "12 s ago" for the last minute, then as `ago`. */
export function secondsAgo(iso: string, now: number): string {
  const seconds = Math.floor(Math.max(0, now - Date.parse(iso)) / 1000);
  return seconds < 60 ? `${seconds} s ago` : ago(iso, now);
}
