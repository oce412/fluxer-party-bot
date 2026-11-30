import test from 'node:test';
import assert from 'node:assert/strict';
import {
  nextRecurringRun,
  nextRecurringRunFromAnchor,
  parseRecurringInterval,
  parseRecurringStartTime,
} from '../src/recurring-messages.js';

test('parses intervals from five minutes through twenty-four hours', () => {
  assert.equal(parseRecurringInterval('5m'), 5);
  assert.equal(parseRecurringInterval('90m'), 90);
  assert.equal(parseRecurringInterval('4h'), 240);
  assert.equal(parseRecurringInterval('24h'), 1440);
  assert.equal(parseRecurringInterval('4m'), null);
  assert.equal(parseRecurringInterval('25h'), null);
  assert.equal(parseRecurringInterval('1d'), null);
  assert.equal(parseRecurringInterval('0h'), null);
  assert.equal(parseRecurringInterval('1.5h'), null);
});

test('parses a local start time with an optional supported zone suffix', () => {
  assert.deepEqual(parseRecurringStartTime('1:00 UTC+3'), {
    startTime: '01:00',
    timeZoneInput: 'UTC+3',
  });
  assert.deepEqual(parseRecurringStartTime('17:15 Europe/Amsterdam'), {
    startTime: '17:15',
    timeZoneInput: 'Europe/Amsterdam',
  });
  assert.equal(parseRecurringStartTime('25:00'), null);
  assert.equal(parseRecurringStartTime('1:90'), null);
});

test('anchors to the selected local clock time and accepts a start time already passed today', () => {
  const now = Date.parse('2026-11-30T12:15:00.000Z'); // 15:15 at UTC+3
  assert.equal(
    nextRecurringRunFromAnchor('1:00', 'UTC+3', 240, now),
    '2026-11-30T14:00:00.000Z', // 17:00 local
  );
  assert.equal(
    nextRecurringRunFromAnchor('1:00', 'UTC+3', 1440, now),
    '2026-12-01T22:00:00.000Z', // 01:00 local tomorrow
  );
});

test('uses the future local start time when it has not occurred yet', () => {
  const now = Date.parse('2026-11-30T12:15:00.000Z');
  assert.equal(
    nextRecurringRunFromAnchor('20:00', 'UTC+3', 300, now),
    '2026-11-30T17:00:00.000Z',
  );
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


test('24-hour repetitions keep the configured local clock time across daylight-saving changes', () => {
  const now = Date.parse('2026-03-28T00:00:00.000Z');
  assert.equal(
    nextRecurringRunFromAnchor('1:00', 'Europe/Amsterdam', 1440, now),
    '2026-03-29T00:00:00.000Z',
  );
  assert.equal(
    nextRecurringRun('2026-03-28T00:00:00.000Z', 1440, Date.parse('2026-03-29T00:30:00.000Z'), 'Europe/Amsterdam'),
    '2026-03-29T23:00:00.000Z',
  );
});
