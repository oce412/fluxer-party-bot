import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('recurring messages and their media assets persist as separate reusable records', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'fluxer-party-schedules-'));
  const previousDataDir = process.env.DATA_DIR;
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATA_DIR = directory;
  delete process.env.DATABASE_URL;

  try {
    const store = await import('../src/store.js?store-schedules-test');
    await store.initStore();
    await store.addMediaAsset({
      id: 'asset-1',
      guildId: 'guild-a',
      filename: 'reminder.png',
      contentType: 'image/png',
      data: Buffer.from([1, 2, 3]),
    });
    const schedule = {
      id: 'repeat-1',
      guildId: 'guild-a',
      channelId: 'channel-a',
      content: 'Need help with homework?',
      intervalMinutes: 240,
      nextRunAt: '2026-12-01T10:00:00.000Z',
      mediaAssetId: 'asset-1',
      enabled: true,
    };
    await store.addScheduledMessage(schedule);

    assert.deepEqual(store.allEvents(), []);
    assert.deepEqual(store.allScheduledMessages(), [schedule]);
    assert.deepEqual(store.getMediaAsset('asset-1').data, Buffer.from([1, 2, 3]));

    schedule.nextRunAt = '2026-12-01T14:00:00.000Z';
    await store.saveScheduledMessages([schedule]);
    const persistedSchedules = JSON.parse(await readFile(path.join(directory, 'scheduled-messages.json'), 'utf8'));
    const persistedMedia = JSON.parse(await readFile(path.join(directory, 'media-assets.json'), 'utf8'));
    assert.equal(persistedSchedules.length, 1);
    assert.equal(persistedSchedules[0].nextRunAt, '2026-12-01T14:00:00.000Z');
    assert.equal(persistedMedia.length, 1);
    assert.equal(persistedMedia[0].data, Buffer.from([1, 2, 3]).toString('base64'));

    const removed = await store.removeScheduledMessage('repeat-1', 'guild-a');
    assert.equal(removed.id, 'repeat-1');
    assert.deepEqual(store.allScheduledMessages(), []);
    assert.equal(store.getMediaAsset('asset-1'), null);
    await store.closeStore();
  } finally {
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await rm(directory, { recursive: true, force: true });
  }
});
