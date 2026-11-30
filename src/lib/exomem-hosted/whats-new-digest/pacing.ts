/**
 * How the monthly digest spreads over days (`send-monthly-whats-new-digest`,
 * D4). The fan-out queues at most the daily limit on each day since the
 * month's first page, and every row it queues is ready at once, so the outbox
 * never holds a digest dated for a later day. The approval page reads the same
 * rules to say how long a month takes. No database here: the page's state
 * module imports it.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** A digest is for last month and stays worth sending through the month it arrives in. */
export function expiryOf(month: string): Date {
  const [year, number] = month.split("-").map(Number);
  return new Date(Date.UTC(year, number + 1, 1));
}

/**
 * The digests the fan-out may still queue now. `day` is the current pacing day
 * (0 on the month's first day); `pacedDay` and `pacedDayCount` are the stored
 * day of the last page and the digests queued on it. The limit less that count
 * while the stored day is current, else the whole limit.
 */
export function queueAllowance(
  day: number,
  dailyLimit: number,
  pacedDay: number | null,
  pacedDayCount: number
): number {
  return pacedDay === day ? Math.max(0, dailyLimit - pacedDayCount) : dailyLimit;
}

/** The days a month's digests take to queue. */
export function sendingDays(digests: number, dailyLimit: number): number {
  return Math.ceil(digests / dailyLimit);
}

/**
 * The digests whose day starts at or after the month's expiry, if no day is
 * missed. The fan-out never queues them: at expiry it closes the month.
 */
export function digestsPastExpiry(
  digests: number,
  dailyLimit: number,
  anchor: Date,
  expiresAt: Date
): number {
  const daysBeforeExpiry = Math.max(
    0,
    Math.ceil((expiresAt.getTime() - anchor.getTime()) / DAY_MS)
  );
  return Math.max(0, digests - daysBeforeExpiry * dailyLimit);
}
