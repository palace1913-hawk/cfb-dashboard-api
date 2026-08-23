-- ============================================================================
-- Transfer portal history
-- Run: npx wrangler d1 execute cfb-dashboard-db --remote --file=./portal-schema.sql
--
-- Source: CFBD /player/portal (free tier, same key the rest of the app uses).
-- Deliberately season-keyed and append-friendly: the value is the SEQUENCE.
-- A player at his third school in four years reads very differently from a
-- four-year starter, and only multi-season rows can show that.
-- ============================================================================

CREATE TABLE IF NOT EXISTS transfer_portal (
  season       INTEGER NOT NULL,
  -- No stable id comes back from the feed, so identity is the transfer itself:
  -- one player leaving one school in one season. A player who enters the portal
  -- twice in a season (it happens) keeps both rows because `origin` differs.
  player_key   TEXT    NOT NULL,        -- normalised name, for joins
  origin       TEXT    NOT NULL,
  player       TEXT    NOT NULL,        -- as printed
  first_name   TEXT,
  last_name    TEXT,
  position     TEXT,
  destination  TEXT,                    -- NULL while still uncommitted
  transfer_date TEXT,
  eligibility  TEXT,                    -- CLASS as reported, never "years left"
  rating       REAL,
  stars        INTEGER,
  -- Resolved scout_players.player_id where a confident match exists. NULL is
  -- normal: the portal covers players this app may not track.
  scout_player_id TEXT,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (season, player_key, origin)
);
CREATE INDEX IF NOT EXISTS idx_portal_player ON transfer_portal (player_key, season);
CREATE INDEX IF NOT EXISTS idx_portal_dest ON transfer_portal (season, destination);
CREATE INDEX IF NOT EXISTS idx_portal_scout ON transfer_portal (scout_player_id);
