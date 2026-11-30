/**
 * How the monthly digest spreads over days (`send-monthly-whats-new-digest`,
 * D4). The fan-out keeps the digests waiting in the outbox plus those sent in
 * the last 24 hours at or below the daily limit, and every row it queues is
 * ready at once. So a month sends at most the limit a day, and the approval
 * page forecasts its days from the same rule. No database here: the page's
 * state module imports it.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** A digest is for last month and stays worth sending through the month it arrives in. */
export function expiryOf(month: string): Date {
  const [year, number] = month.split("-").map(Number);
  return new Date(Date.UTC(year, number + 1, 1));
}

/** The days a month's digests take to send at the limit: a forecast, since a missed tick or a retry moves it. */
export function sendingDays(digests: number, dailyLimit: number): number {
  return Math.ceil(digests / dailyLimit);
}

/**
 * A forecast of the digests left when the month reaches its expiry: what the
 * limit cannot send in the days from `anchor` to expiry. The fan-out never
 * queues them: at expiry it closes the month and stores the real count.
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
