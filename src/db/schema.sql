-- DDL for the aggregator (LLD §4). Every statement is IF NOT EXISTS so that
-- migrate() is idempotent and restart-safe: re-running it against a populated
-- DB is a no-op and never drops data. Timestamps are timestamptz.
--
-- The identity-mapping seed (LLD §9) is NOT here — it is applied by migrate.ts
-- with the configured ids so it stays env-configurable.

-- Client-facing match identity.
CREATE TABLE IF NOT EXISTS matches (
  client_match_id TEXT PRIMARY KEY,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- provider match id -> client match id.
CREATE TABLE IF NOT EXISTS provider_match_map (
  provider          TEXT NOT NULL,
  provider_match_id TEXT NOT NULL,
  client_match_id   TEXT NOT NULL REFERENCES matches(client_match_id),
  PRIMARY KEY (provider, provider_match_id)
);

-- Current (latest-applied) snapshot per (match, provider). One row per provider
-- per match; the conditional upsert keeps only the newest tuple.
CREATE TABLE IF NOT EXISTS score_snapshots (
  client_match_id TEXT NOT NULL REFERENCES matches(client_match_id),
  provider        TEXT NOT NULL,
  sequence        BIGINT NOT NULL,
  revision        INT    NOT NULL,
  status          TEXT   NOT NULL,
  innings         INT    NOT NULL,
  runs            INT    NOT NULL,
  wickets         INT    NOT NULL,
  overs           TEXT   NOT NULL,
  occurred_at     TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (client_match_id, provider)
);

-- Current commentary per logical ball, keyed by (match, provider, ballId).
CREATE TABLE IF NOT EXISTS commentary (
  client_match_id TEXT NOT NULL REFERENCES matches(client_match_id),
  provider        TEXT NOT NULL,
  ball_id         TEXT NOT NULL,
  sequence        BIGINT NOT NULL,
  revision        INT    NOT NULL,
  innings         INT,
  over            INT,
  ball            INT,
  text            TEXT   NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (client_match_id, provider, ball_id)
);
CREATE INDEX IF NOT EXISTS commentary_order_idx
  ON commentary (client_match_id, provider, sequence);

-- Idempotency ledger for push delivery.
CREATE TABLE IF NOT EXISTS processed_deliveries (
  provider     TEXT NOT NULL,
  delivery_id  TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, delivery_id)
);
