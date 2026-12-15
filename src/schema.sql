-- Additive migration. Apply after docs/schema-additions.sql when using a restricted login.
ALTER TABLE tsukibot.pricealerts ADD COLUMN IF NOT EXISTS snooze_until timestamptz,
  ADD COLUMN IF NOT EXISTS recurring boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS fast boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_transition timestamptz,
  ADD COLUMN IF NOT EXISTS armed boolean NOT NULL DEFAULT true;
CREATE TABLE IF NOT EXISTS tsukibot.alert_requests (
  utc_day date PRIMARY KEY, used int NOT NULL
);
ALTER TABLE tsukibot.holdings ADD COLUMN IF NOT EXISTS cost_usd numeric;
ALTER TABLE tsukibot.scheduled_posts ADD COLUMN IF NOT EXISTS next_due timestamptz,
  ADD COLUMN IF NOT EXISTS last_attempt timestamptz,
  ADD COLUMN IF NOT EXISTS paused boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS zone text,
  ADD COLUMN IF NOT EXISTS local_time time;
-- Seed the old schedules once. Recomputing next_due on restart would move jobs that
-- are already in the queue or waiting for a retry.
UPDATE tsukibot.scheduled_posts SET next_due = COALESCE(date_trunc('minute', last_run) +
  interval_minutes * INTERVAL '1 minute', date_trunc('minute', NOW())) WHERE next_due IS NULL;
ALTER TABLE tsukibot.scheduled_posts ALTER COLUMN next_due SET DEFAULT date_trunc('minute', NOW());

-- A post is unique per scheduled occurrence. Price alerts leave job_id NULL so
-- different users can receive their own DMs for the very same price crossing.
CREATE TABLE IF NOT EXISTS tsukibot.deliveries (
  delivery_id bigserial PRIMARY KEY,
  kind text NOT NULL,
  user_id text NOT NULL,
  job_id bigint,
  due timestamptz NOT NULL DEFAULT NOW(),
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  attempts int NOT NULL DEFAULT 0,
  retry_at timestamptz NOT NULL DEFAULT NOW(),
  lease_until timestamptz,
  delivered_at timestamptz,
  UNIQUE (job_id, due)
);
CREATE INDEX IF NOT EXISTS delivery_pending ON tsukibot.deliveries(kind, retry_at) WHERE state='pending';
CREATE INDEX IF NOT EXISTS delivery_user ON tsukibot.deliveries(user_id, delivery_id DESC);
CREATE TABLE IF NOT EXISTS tsukibot.watch_assets (
  user_id text NOT NULL, coin_id text NOT NULL, symbol text NOT NULL,
  position bigserial, PRIMARY KEY(user_id,coin_id)
);
-- tsukibot.profiles stores each user's list as one character(1000) string like
-- "{btc,eth,sol}". Only the first run should unpack it, or we would undo later removals.
-- Keep the original symbol until the user resolves it to a specific CoinGecko ID.
CREATE TABLE IF NOT EXISTS tsukibot.migrations (name text PRIMARY KEY);
WITH first_run AS (
  INSERT INTO tsukibot.migrations VALUES ('watch_assets') ON CONFLICT DO NOTHING RETURNING name
)
INSERT INTO tsukibot.watch_assets(user_id,coin_id,symbol)
 SELECT trim(id), 'legacy:' || lower(symbol), upper(symbol) FROM first_run, tsukibot.profiles,
 unnest(string_to_array(regexp_replace(trim(coins),'[{}\s]','','g'),',')) AS symbol
 WHERE id IS NOT NULL AND symbol <> '' ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS tsukibot.tags (
  guild_id text NOT NULL, name text NOT NULL, author_id text, link text NOT NULL,
  PRIMARY KEY(guild_id, name)
);
-- Reservations count towards the UTC day's budget even while a request is in flight.
CREATE TABLE IF NOT EXISTS tsukibot.ai_usage (
  id bigserial PRIMARY KEY, owner_id text, created_at timestamptz NOT NULL DEFAULT now(),
  estimate numeric NOT NULL, settled boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS ai_usage_day ON tsukibot.ai_usage(created_at);
