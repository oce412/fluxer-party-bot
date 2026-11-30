import test from 'node:test';
import assert from 'node:assert/strict';
import { nextRecurringRun, parseRecurringInterval } from '../src/recurring-messages.js';

test('parses recurring intervals from one to twelve hours', () => {
  assert.equal(parseRecurringInterval('1h'), 60);
  assert.equal(parseRecurringInterval('90m'), 90);
  assert.equal(parseRecurringInterval('12h'), 720);
  assert.equal(parseRecurringInterval('59m'), null);
  assert.equal(parseRecurringInterval('13h'), null);
  assert.equal(parseRecurringInterval('1d'), null);
  assert.equal(parseRecurringInterval('0h'), null);
  assert.equal(parseRecurringInterval('1.5h'), null);
});

test('advances to the next future occurrence without a catch-up burst', () => {
  const start = Date.parse('2026-11-30T10:00:00.000Z');
  assert.equal(
    nextRecurringRun('2026-11-30T10:00:00.000Z', 120, start),
    '2026-11-30T12:00:00.000Z',
  );
  assert.equal(
    nextRecurringRun('2026-11-30T10:00:00.000Z', 120, Date.parse('2026-11-30T15:15:00.000Z')),
    '2026-11-30T16:00:00.000Z',
  );
  assert.throws(() => nextRecurringRun('invalid', 120, start), TypeError);
});
