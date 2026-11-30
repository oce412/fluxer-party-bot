import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Pool } from 'pg';
import { applyMigrations } from './db-migrations.js';
import { log } from './logger.js';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const dataDirectory = path.resolve(projectRoot, process.env.DATA_DIR?.trim() || 'data');
const eventsFile = path.join(dataDirectory, 'events.json');
const settingsFile = path.join(dataDirectory, 'settings.json');
const scheduledMessagesFile = path.join(dataDirectory, 'scheduled-messages.json');
const mediaAssetsFile = path.join(dataDirectory, 'media-assets.json');

let events = [];
let scheduledMessages = [];
let mediaAssets = [];
let guildSettings = {};
let userSettings = {};
let pool = null;
let backend = 'json';
const fileWriteQueues = new Map();
let postgresEventsWriteQueue = Promise.resolve();
let postgresScheduledMessagesWriteQueue = Promise.resolve();
let postgresMediaAssetsWriteQueue = Promise.resolve();

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    throw error;
  }
}

export async function initStore() {
  await mkdir(dataDirectory, { recursive: true });
  const legacyEvents = await readJson(eventsFile, []);
  const legacySettings = await readJson(settingsFile, {});
  const legacyScheduledMessages = await readJson(scheduledMessagesFile, []);
  const legacyMediaAssets = await readJson(mediaAssetsFile, []);
  if (!Array.isArray(legacyEvents)) throw new Error('data/events.json must contain a JSON array.');
  if (!legacySettings || typeof legacySettings !== 'object' || Array.isArray(legacySettings)) {
    throw new Error('data/settings.json must contain a JSON object.');
  }
  if (!Array.isArray(legacyScheduledMessages)) throw new Error('data/scheduled-messages.json must contain a JSON array.');
  if (!Array.isArray(legacyMediaAssets)) throw new Error('data/media-assets.json must contain a JSON array.');

  if (String(process.env.DATABASE_URL ?? '').trim()) {
    try {
      await initPostgres(legacyEvents, legacySettings, legacyScheduledMessages, legacyMediaAssets);
      backend = 'postgresql';
    } catch (error) {
      const failedPool = pool;
      pool = null;
      if (failedPool) await failedPool.end().catch(() => {});
      throw error;
    }
  } else {
    events = legacyEvents;
    scheduledMessages = legacyScheduledMessages;
    mediaAssets = legacyMediaAssets.map((asset) => ({ ...asset, data: decodeMediaAssetData(asset?.data) }));
    guildSettings = legacySettings.guilds && typeof legacySettings.guilds === 'object' ? legacySettings.guilds : {};
    userSettings = legacySettings.users && typeof legacySettings.users === 'object' ? legacySettings.users : {};
    backend = 'json';
  }

  log.info('Store ready', {
    backend,
    savedEventCount: events.length,
    savedScheduledMessageCount: scheduledMessages.length,
    savedMediaAssetCount: mediaAssets.length,
    configuredServerCount: Object.keys(guildSettings).length,
    dataDirectory: backend === 'json' ? dataDirectory : undefined,
  });
}

function decodeMediaAssetData(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'base64');
  if (value && value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
  if (Array.isArray(value)) return Buffer.from(value);
  throw new Error('Media asset data must be a base64 string or byte buffer.');
}

function serializeMediaAssets() {
  return JSON.stringify(mediaAssets.map(({ data, ...asset }) => ({
    ...asset,
    data: Buffer.from(data).toString('base64'),
  })), null, 2);
}

async function initPostgres(legacyEvents, legacySettings, legacyScheduledMessages, legacyMediaAssets) {
  const sslEnabled = ['1', 'true', 'yes'].includes(String(process.env.DATABASE_SSL ?? '').toLowerCase());
  const max = Math.max(1, Math.min(20, Number.parseInt(process.env.DATABASE_POOL_MAX ?? '5', 10) || 5));
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30_000,
    ...(sslEnabled ? { ssl: { rejectUnauthorized: !['0', 'false', 'no'].includes(String(process.env.DATABASE_SSL_REJECT_UNAUTHORIZED ?? 'true').toLowerCase()) } } : {}),
  });
  pool.on('error', (error) => log.error('PostgreSQL idle client error', { error }));

  await pool.query('SELECT 1');
  await applyMigrations(pool);

  // When a DATABASE_URL is first configured, import the existing JSON data only
  // into empty tables. This lets a developer move from local testing to SQL without
  // accidentally overwriting a database that already contains data.
  const eventCount = Number((await pool.query('SELECT COUNT(*)::int AS count FROM party_events')).rows[0].count);
  if (eventCount === 0 && legacyEvents.length) {
    await persistEvents(legacyEvents);
    log.info('Imported local events into PostgreSQL', { importedEventCount: legacyEvents.length });
  }

  const mediaAssetCount = Number((await pool.query('SELECT COUNT(*)::int AS count FROM party_media_assets')).rows[0].count);
  if (mediaAssetCount === 0 && legacyMediaAssets.length) {
    await persistMediaAssets(legacyMediaAssets.map((asset) => ({ ...asset, data: decodeMediaAssetData(asset?.data) })));
    log.info('Imported local media assets into PostgreSQL', { importedMediaAssetCount: legacyMediaAssets.length });
  }

  const scheduledMessageCount = Number((await pool.query('SELECT COUNT(*)::int AS count FROM party_scheduled_messages')).rows[0].count);
  if (scheduledMessageCount === 0 && legacyScheduledMessages.length) {
    await persistScheduledMessages(legacyScheduledMessages);
    log.info('Imported local recurring messages into PostgreSQL', { importedScheduledMessageCount: legacyScheduledMessages.length });
  }

  const guildCount = Number((await pool.query('SELECT COUNT(*)::int AS count FROM party_guild_settings')).rows[0].count);
  const legacyGuilds = legacySettings.guilds && typeof legacySettings.guilds === 'object' ? legacySettings.guilds : {};
  if (guildCount === 0) {
    for (const [guildId, settings] of Object.entries(legacyGuilds)) {
      await pool.query(
        `INSERT INTO party_guild_settings (guild_id, settings) VALUES ($1, $2::jsonb)
         ON CONFLICT (guild_id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW()`,
        [guildId, JSON.stringify(settings)],
      );
    }
  }

  const userCount = Number((await pool.query('SELECT COUNT(*)::int AS count FROM party_user_settings')).rows[0].count);
  const legacyUsers = legacySettings.users && typeof legacySettings.users === 'object' ? legacySettings.users : {};
  if (userCount === 0) {
    for (const [compoundKey, settings] of Object.entries(legacyUsers)) {
      const separator = compoundKey.indexOf(':');
      if (separator < 1 || !settings?.timeZone) continue;
      await pool.query(
        `INSERT INTO party_user_settings (guild_id, user_id, time_zone) VALUES ($1, $2, $3)
         ON CONFLICT (guild_id, user_id) DO UPDATE SET time_zone = EXCLUDED.time_zone, updated_at = NOW()`,
        [compoundKey.slice(0, separator), compoundKey.slice(separator + 1), settings.timeZone],
      );
    }
  }

  const eventRows = await pool.query('SELECT payload FROM party_events ORDER BY starts_at NULLS LAST, id');
  events = eventRows.rows.map((row) => row.payload).filter((item) => item && typeof item === 'object');

  const scheduleRows = await pool.query('SELECT payload FROM party_scheduled_messages ORDER BY next_run_at, id');
  scheduledMessages = scheduleRows.rows.map((row) => row.payload).filter((item) => item && typeof item === 'object');

  const mediaRows = await pool.query('SELECT id, guild_id, filename, content_type, data FROM party_media_assets ORDER BY created_at, id');
  mediaAssets = mediaRows.rows.map((row) => ({
    id: row.id,
    guildId: row.guild_id,
    filename: row.filename,
    contentType: row.content_type,
    data: Buffer.from(row.data),
  }));

  guildSettings = {};
  const guildRows = await pool.query('SELECT guild_id, settings FROM party_guild_settings');
  for (const row of guildRows.rows) guildSettings[row.guild_id] = row.settings ?? {};

  userSettings = {};
  const userRows = await pool.query('SELECT guild_id, user_id, time_zone FROM party_user_settings WHERE time_zone IS NOT NULL');
  for (const row of userRows.rows) userSettings[`${row.guild_id}:${row.user_id}`] = { timeZone: row.time_zone };
}

export function storageBackend() {
  return backend;
}

export async function isStoreHealthy() {
  if (backend === 'postgresql') {
    if (!pool) return false;
    await pool.query('SELECT 1');
  }
  return true;
}

export function allEvents() {
  return events;
}


export function allScheduledMessages() {
  return scheduledMessages;
}

export function getMediaAsset(assetId) {
  const asset = mediaAssets.find((item) => String(item.id) === String(assetId));
  return asset ? { ...asset, data: Buffer.from(asset.data) } : null;
}

export async function addMediaAsset(asset) {
  if (!asset?.id || !asset?.guildId || !asset?.filename || !asset?.contentType || !asset?.data) {
    throw new TypeError('A media asset requires id, guildId, filename, contentType and data.');
  }
  const record = { ...asset, data: Buffer.from(asset.data) };
  mediaAssets.push(record);
  try {
    await saveMediaAssets([record]);
  } catch (error) {
    mediaAssets = mediaAssets.filter((item) => item.id !== record.id);
    throw error;
  }
  return record.id;
}

export async function saveMediaAssets(assetsToSave = null) {
  const targets = Array.isArray(assetsToSave) ? assetsToSave : mediaAssets;
  if (backend === 'postgresql') {
    const operation = postgresMediaAssetsWriteQueue.then(() => persistMediaAssets(targets));
    postgresMediaAssetsWriteQueue = operation.catch(() => {});
    return operation;
  }
  return queueAtomicWrite('mediaAssets', mediaAssetsFile, serializeMediaAssets());
}

async function persistMediaAssets(assetsToSave) {
  if (!pool || assetsToSave.length === 0) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const asset of assetsToSave) {
      await client.query(
        'INSERT INTO party_media_assets (id, guild_id, filename, content_type, data) VALUES ($1, $2, $3, $4, $5) ' +
        'ON CONFLICT (id) DO UPDATE SET guild_id = EXCLUDED.guild_id, filename = EXCLUDED.filename, ' +
        'content_type = EXCLUDED.content_type, data = EXCLUDED.data',
        [asset.id, asset.guildId, asset.filename, asset.contentType, Buffer.from(asset.data)],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function removeMediaAsset(assetId) {
  const id = String(assetId ?? '').trim();
  if (!id) return false;
  const index = mediaAssets.findIndex((asset) => String(asset.id) === id);
  if (index < 0) return false;
  const removed = mediaAssets.splice(index, 1)[0];
  try {
    if (backend === 'postgresql') {
      const operation = postgresMediaAssetsWriteQueue.then(() => pool.query(
        'DELETE FROM party_media_assets WHERE id = $1',
        [id],
      ));
      postgresMediaAssetsWriteQueue = operation.catch(() => {});
      await operation;
    } else {
      await queueAtomicWrite('mediaAssets', mediaAssetsFile, serializeMediaAssets());
    }
  } catch (error) {
    mediaAssets.splice(index, 0, removed);
    throw error;
  }
  return true;
}

export async function addScheduledMessage(schedule) {
  if (!schedule?.id || !schedule?.guildId || !schedule?.channelId || !schedule?.nextRunAt) {
    throw new TypeError('A recurring message requires id, guildId, channelId and nextRunAt.');
  }
  if (scheduledMessages.some((item) => item.id === schedule.id)) {
    throw new Error('A recurring message with this ID already exists.');
  }
  scheduledMessages.push(schedule);
  try {
    await saveScheduledMessages([schedule]);
  } catch (error) {
    scheduledMessages = scheduledMessages.filter((item) => item.id !== schedule.id);
    throw error;
  }
  return schedule;
}

export async function saveScheduledMessages(messagesToSave = null) {
  const targets = Array.isArray(messagesToSave) ? messagesToSave : scheduledMessages;
  if (backend === 'postgresql') {
    const operation = postgresScheduledMessagesWriteQueue.then(() => persistScheduledMessages(targets));
    postgresScheduledMessagesWriteQueue = operation.catch(() => {});
    return operation;
  }
  return queueAtomicWrite('scheduledMessages', scheduledMessagesFile, JSON.stringify(scheduledMessages, null, 2));
}

async function persistScheduledMessages(messagesToSave) {
  if (!pool || messagesToSave.length === 0) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const schedule of messagesToSave) {
      await client.query(
        'INSERT INTO party_scheduled_messages (id, guild_id, channel_id, next_run_at, enabled, payload, updated_at) ' +
        'VALUES ($1, $2, $3, $4::timestamptz, $5, $6::jsonb, NOW()) ' +
        'ON CONFLICT (id) DO UPDATE SET guild_id = EXCLUDED.guild_id, channel_id = EXCLUDED.channel_id, ' +
        'next_run_at = EXCLUDED.next_run_at, enabled = EXCLUDED.enabled, payload = EXCLUDED.payload, updated_at = NOW()',
        [schedule.id, schedule.guildId, schedule.channelId, schedule.nextRunAt, schedule.enabled !== false, JSON.stringify(schedule)],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function removeScheduledMessage(scheduleId, guildId = null) {
  const id = String(scheduleId ?? '').trim();
  const index = scheduledMessages.findIndex((item) => item.id === id
    && (!guildId || String(item.guildId) === String(guildId)));
  if (index < 0) return null;
  const removed = scheduledMessages.splice(index, 1)[0];
  try {
    if (backend === 'postgresql') {
      const operation = postgresScheduledMessagesWriteQueue.then(() => pool.query(
        'DELETE FROM party_scheduled_messages WHERE id = $1 AND ($2::text IS NULL OR guild_id = $2)',
        [id, guildId ? String(guildId) : null],
      ));
      postgresScheduledMessagesWriteQueue = operation.catch(() => {});
      await operation;
    } else {
      await queueAtomicWrite('scheduledMessages', scheduledMessagesFile, JSON.stringify(scheduledMessages, null, 2));
    }
  } catch (error) {
    scheduledMessages.splice(index, 0, removed);
    throw error;
  }

  if (removed.mediaAssetId
    && !events.some((event) => event.mediaAssetId === removed.mediaAssetId)
    && !scheduledMessages.some((item) => item.mediaAssetId === removed.mediaAssetId)) {
    await removeMediaAsset(removed.mediaAssetId);
  }
  return removed;
}

export async function addEvents(newEvents) {
  events.push(...newEvents);
  try {
    await saveEvents(newEvents);
  } catch (error) {
    const ids = new Set(newEvents.map((event) => event.id));
    events = events.filter((event) => !ids.has(event.id));
    throw error;
  }
}

/** Persist only the supplied, mutated events where possible. Omitting the argument
 * means persist the whole in-memory snapshot (used for JSON storage and migrations). */
export async function saveEvents(eventsToSave = null) {
  const targets = Array.isArray(eventsToSave) ? eventsToSave : events;
  if (backend === 'postgresql') {
    const operation = postgresEventsWriteQueue.then(() => persistEvents(targets));
    postgresEventsWriteQueue = operation.catch(() => {});
    return operation;
  }
  return queueAtomicWrite('events', eventsFile, JSON.stringify(events, null, 2));
}

async function persistEvents(eventsToSave) {
  if (!pool || eventsToSave.length === 0) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const event of eventsToSave) {
      await client.query(
        `INSERT INTO party_events
          (id, guild_id, series_id, series_index, status, starts_at, channel_id, message_id, payload, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7, $8, $9::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET
           guild_id = EXCLUDED.guild_id,
           series_id = EXCLUDED.series_id,
           series_index = EXCLUDED.series_index,
           status = EXCLUDED.status,
           starts_at = EXCLUDED.starts_at,
           channel_id = EXCLUDED.channel_id,
           message_id = EXCLUDED.message_id,
           payload = EXCLUDED.payload,
           updated_at = NOW()`,
        [
          event.id,
          event.guildId,
          event.seriesId ?? null,
          event.seriesIndex ?? null,
          event.status ?? 'scheduled',
          event.startsAt ?? null,
          event.channelId ?? null,
          event.messageId ?? null,
          JSON.stringify(event),
        ],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Permanently remove all application records belonging to a community.
 * Called only for a permanent GuildDelete (not temporary gateway unavailability).
 */
export async function deleteGuildData(guildId) {
  const id = String(guildId ?? '').trim();
  if (!id) throw new TypeError('A valid guild ID is required for data deletion.');

  const removedEventCount = events.filter((event) => String(event.guildId ?? event.guild_id ?? '') === id).length;
  const removedScheduledMessageCount = scheduledMessages.filter((item) => String(item.guildId ?? '') === id).length;
  const removedMediaAssetCount = mediaAssets.filter((item) => String(item.guildId ?? '') === id).length;
  const removedUserSettingCount = Object.keys(userSettings).filter((key) => key.startsWith(`${id}:`)).length;

  if (backend === 'postgresql') {
    await Promise.all([
      postgresEventsWriteQueue,
      postgresScheduledMessagesWriteQueue,
      postgresMediaAssetsWriteQueue,
    ]);
    // Serialize deletion behind prior writes so a queued upsert cannot recreate records.
    const operation = postgresEventsWriteQueue.then(async () => {
      if (!pool) throw new Error('PostgreSQL pool is unavailable during community data deletion.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM party_events WHERE guild_id = $1', [id]);
        await client.query('DELETE FROM party_scheduled_messages WHERE guild_id = $1', [id]);
        await client.query('DELETE FROM party_media_assets WHERE guild_id = $1', [id]);
        await client.query('DELETE FROM party_guild_settings WHERE guild_id = $1', [id]);
        await client.query('DELETE FROM party_user_settings WHERE guild_id = $1', [id]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    });
    postgresEventsWriteQueue = operation.catch(() => {});
    postgresScheduledMessagesWriteQueue = operation.catch(() => {});
    postgresMediaAssetsWriteQueue = operation.catch(() => {});
    await operation;
  }

  events = events.filter((event) => String(event.guildId ?? event.guild_id ?? '') !== id);
  scheduledMessages = scheduledMessages.filter((item) => String(item.guildId ?? '') !== id);
  mediaAssets = mediaAssets.filter((item) => String(item.guildId ?? '') !== id);
  delete guildSettings[id];
  for (const key of Object.keys(userSettings)) {
    if (key.startsWith(`${id}:`)) delete userSettings[key];
  }

  if (backend === 'json') {
    await Promise.all([
      queueAtomicWrite('events', eventsFile, JSON.stringify(events, null, 2)),
      queueAtomicWrite('scheduledMessages', scheduledMessagesFile, JSON.stringify(scheduledMessages, null, 2)),
      queueAtomicWrite('mediaAssets', mediaAssetsFile, serializeMediaAssets()),
      queueAtomicWrite('settings', settingsFile, JSON.stringify({ guilds: guildSettings, users: userSettings }, null, 2)),
    ]);
  }

  log.info('Deleted community application data', {
    guildId: id,
    removedEventCount,
    removedScheduledMessageCount,
    removedMediaAssetCount,
    removedUserSettingCount,
  });
  return { guildId: id, removedEventCount, removedScheduledMessageCount, removedMediaAssetCount, removedUserSettingCount };
}

export function getGuildSettings(guildId) {
  return { ...(guildSettings[guildId] ?? {}) };
}

export async function updateGuildSettings(guildId, patch) {
  const previous = guildSettings[guildId] ? { ...guildSettings[guildId] } : undefined;
  guildSettings[guildId] = { ...(guildSettings[guildId] ?? {}), ...patch };
  try {
    await saveSettings(guildId);
  } catch (error) {
    if (previous) guildSettings[guildId] = previous;
    else delete guildSettings[guildId];
    throw error;
  }
  return getGuildSettings(guildId);
}

export function getUserTimeZone(guildId, userId) {
  return userSettings[`${guildId}:${userId}`]?.timeZone ?? null;
}

export async function setUserTimeZone(guildId, userId, timeZone) {
  const key = `${guildId}:${userId}`;
  const previous = userSettings[key];
  if (!timeZone) delete userSettings[key];
  else userSettings[key] = { timeZone };
  try {
    if (backend === 'postgresql') {
      if (timeZone) {
        await pool.query(
          `INSERT INTO party_user_settings (guild_id, user_id, time_zone) VALUES ($1, $2, $3)
           ON CONFLICT (guild_id, user_id) DO UPDATE SET time_zone = EXCLUDED.time_zone, updated_at = NOW()`,
          [guildId, userId, timeZone],
        );
      } else {
        await pool.query('DELETE FROM party_user_settings WHERE guild_id = $1 AND user_id = $2', [guildId, userId]);
      }
    } else {
      await saveSettings();
    }
  } catch (error) {
    if (previous) userSettings[key] = previous;
    else delete userSettings[key];
    throw error;
  }
}

async function saveSettings(guildId = null) {
  if (backend === 'postgresql') {
    if (guildId) {
      await pool.query(
        `INSERT INTO party_guild_settings (guild_id, settings) VALUES ($1, $2::jsonb)
         ON CONFLICT (guild_id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW()`,
        [guildId, JSON.stringify(guildSettings[guildId] ?? {})],
      );
    }
    return;
  }
  const snapshot = JSON.stringify({ guilds: guildSettings, users: userSettings }, null, 2);
  return queueAtomicWrite('settings', settingsFile, snapshot);
}

export async function closeStore() {
  if (pool) {
    const current = pool;
    pool = null;
    await current.end();
  }
}

function queueAtomicWrite(kind, filePath, contents) {
  const tempPath = `${filePath}.tmp`;
  const previous = fileWriteQueues.get(kind) ?? Promise.resolve();
  const operation = previous.then(async () => {
    await mkdir(dataDirectory, { recursive: true });
    await writeFile(tempPath, contents, 'utf8');
    await rename(tempPath, filePath);
  });
  fileWriteQueues.set(kind, operation.catch(() => {}));
  return operation;
}
