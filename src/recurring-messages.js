const MIN_INTERVAL_MINUTES = 60;
const MAX_INTERVAL_MINUTES = 12 * 60;

export function parseRecurringInterval(value) {
  const match = String(value ?? '').trim().toLowerCase().match(/^(\d+)(m|h)$/);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount < 1) return null;
  const minutes = amount * (match[2] === 'h' ? 60 : 1);
  return minutes >= MIN_INTERVAL_MINUTES && minutes <= MAX_INTERVAL_MINUTES ? minutes : null;
}

/**
 * Advance an existing schedule to the first occurrence after now.
 * Missed deliveries are skipped rather than replayed in a burst after downtime.
 */
export function nextRecurringRun(nextRunAt, intervalMinutes, nowMillis = Date.now()) {
  const interval = Number(intervalMinutes);
  const due = Date.parse(nextRunAt);
  if (!Number.isFinite(due) || !Number.isInteger(interval) || interval < MIN_INTERVAL_MINUTES) {
    throw new TypeError('A valid next-run timestamp and recurring interval are required.');
  }
  const intervalMs = interval * 60_000;
  let next = due + intervalMs;
  if (next <= nowMillis) {
    next += (Math.floor((nowMillis - next) / intervalMs) + 1) * intervalMs;
  }
  return new Date(next).toISOString();
}
