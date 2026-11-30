CREATE TABLE IF NOT EXISTS party_scheduled_messages (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  next_run_at TIMESTAMPTZ NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS party_scheduled_messages_due_idx
  ON party_scheduled_messages (guild_id, enabled, next_run_at);

CREATE TABLE IF NOT EXISTS party_media_assets (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS party_media_assets_guild_idx
  ON party_media_assets (guild_id);
