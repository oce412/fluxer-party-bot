import { DateTime } from 'luxon';

const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 24 * 60;

export function parseRecurringInterval(value) {
  const match = String(value ?? '').trim().toLowerCase().match(/^(\d+)(m|h)$/);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount < 1) return null;
  const minutes = amount * (match[2] === 'h' ? 60 : 1);
  return minutes >= MIN_INTERVAL_MINUTES && minutes <= MAX_INTERVAL_MINUTES ? minutes : null;
}

/** Parse a local wall-clock time, optionally followed by an IANA zone or UTC offset. */
export function parseRecurringStartTime(value) {
  const match = String(value ?? '').trim().match(/^(\d{1,2}):([0-5]\d)(?:\s+(.+))?$/);
  if (!match) return null;
  const hour = Number(match[1]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  return {
    startTime: String(hour).padStart(2, '0') + ':' + match[2],
    timeZoneInput: String(match[3] ?? '').trim() || null,
  };
}

/**
 * Pick the first slot strictly after now from today's local clock-time anchor.
 * The anchor may already be in the past; the interval determines the next slot.
 */
export function nextRecurringRunFromAnchor(startTime, timeZone, intervalMinutes, nowMillis = Date.now()) {
  const parsed = parseRecurringStartTime(startTime);
  const interval = Number(intervalMinutes);
  if (!parsed || !Number.isInteger(interval) || interval < MIN_INTERVAL_MINUTES || interval > MAX_INTERVAL_MINUTES) {
    throw new TypeError('A valid local start time and a recurring interval from 5 minutes to 24 hours are required.');
  }
  if (!DateTime.fromMillis(nowMillis, { zone: timeZone }).isValid) {
    throw new TypeError('A supported time zone is required.');
  }

  const now = DateTime.fromMillis(nowMillis, { zone: timeZone });
  const [hour, minute] = parsed.startTime.split(':').map(Number);
  const anchor = DateTime.fromObject({
    year: now.year,
    month: now.month,
    day: now.day,
    hour,
    minute,
    second: 0,
    millisecond: 0,
  }, { zone: timeZone });

  if (!anchor.isValid || anchor.toFormat('HH:mm') !== parsed.startTime) {
    throw new TypeError('The selected local start time is invalid in this time zone.');
  }
  if (interval === MAX_INTERVAL_MINUTES) {
    const next = anchor.toMillis() > nowMillis ? anchor : anchor.plus({ days: 1 });
    return next.toUTC().toISO({ suppressMilliseconds: true });
  }
  const intervalMs = interval * 60_000;
  const slotsAfterAnchor = Math.max(0, Math.floor((nowMillis - anchor.toMillis()) / intervalMs) + 1);
  return DateTime.fromMillis(anchor.toMillis() + slotsAfterAnchor * intervalMs, { zone: 'utc' })
    .toISO({ suppressMilliseconds: true });
}

/**
 * Advance an existing schedule to the first occurrence after now.
 * Missed deliveries are skipped rather than replayed in a burst after downtime.
 */
export function nextRecurringRun(nextRunAt, intervalMinutes, nowMillis = Date.now(), timeZone = 'UTC') {
  const interval = Number(intervalMinutes);
  const due = Date.parse(nextRunAt);
  if (!Number.isFinite(due) || !Number.isInteger(interval)
    || interval < MIN_INTERVAL_MINUTES || interval > MAX_INTERVAL_MINUTES) {
    throw new TypeError('A valid next-run timestamp and a recurring interval from 5 minutes to 24 hours are required.');
  }
  if (interval === MAX_INTERVAL_MINUTES) {
    let next = DateTime.fromMillis(due, { zone: 'utc' }).setZone(timeZone).plus({ days: 1 });
    if (!next.isValid) throw new TypeError('A supported time zone is required.');
    const localNow = DateTime.fromMillis(nowMillis, { zone: timeZone });
    if (next.toMillis() <= nowMillis) {
      const elapsedLocalDays = Math.max(0, Math.floor(localNow.startOf('day').diff(next.startOf('day'), 'days').days));
      next = next.plus({ days: elapsedLocalDays });
      if (next.toMillis() <= nowMillis) next = next.plus({ days: 1 });
    }
    return next.toUTC().toISO({ suppressMilliseconds: true });
  }
  const intervalMs = interval * 60_000;
  let next = due + intervalMs;
  if (next <= nowMillis) {
    next += (Math.floor((nowMillis - next) / intervalMs) + 1) * intervalMs;
  }
  return new Date(next).toISOString();
}
