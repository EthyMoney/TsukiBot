-- Apply with psql as the migration administrator, after the schema scripts.
-- Supply TSUKIBOT_RUNTIME_PASSWORD only for first creation.
\set ON_ERROR_STOP on
\getenv runtime_password TSUKIBOT_RUNTIME_PASSWORD
SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tsuki_runtime') AS role_exists \gset
\if :role_exists
\else
  \if :{?runtime_password}
    SELECT length(:'runtime_password') > 0 AS has_password \gset
    \if :has_password
      SELECT format('CREATE ROLE tsuki_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L', :'runtime_password') \gexec
    \else
      DO $$ BEGIN RAISE EXCEPTION 'TSUKIBOT_RUNTIME_PASSWORD must not be empty when creating tsuki_runtime.'; END $$;
    \endif
  \else
    DO $$ BEGIN RAISE EXCEPTION 'TSUKIBOT_RUNTIME_PASSWORD must be set when creating tsuki_runtime.'; END $$;
  \endif
\endif
GRANT USAGE ON SCHEMA tsukibot TO tsuki_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  tsukibot.pricealerts, tsukibot.alert_requests, tsukibot.holdings, tsukibot.watch_assets, tsukibot.scheduled_posts,
  tsukibot.tags, tsukibot.deliveries, tsukibot.usage_events, tsukibot.feature_snapshots, tsukibot.ai_usage
  TO tsuki_runtime;
-- Old profile rows still need to be removable through /privacy. All new
-- watchlist entries go into watch_assets, so the bot never writes to profiles.
GRANT SELECT, DELETE ON tsukibot.profiles TO tsuki_runtime;
GRANT SELECT, INSERT ON tsukibot.migrations TO tsuki_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA tsukibot TO tsuki_runtime;
