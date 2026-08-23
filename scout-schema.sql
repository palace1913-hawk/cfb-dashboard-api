-- ============================================================================
-- Scouting Report — schema additions
-- Run with: npx wrangler d1 execute cfb-dashboard-db --remote --file=./scout-schema.sql
--
-- Deliberately SEPARATE from the ff_* tables. Those hold the Top-25-only
-- fantasy pool and are the draftable player universe; widening them to all of
-- FBS would silently change who can be drafted. Scouting gets its own tables
-- covering all 138 FBS teams.
-- ============================================================================

-- Every FBS skill player, refreshed weekly from CFBD /roster.
CREATE TABLE IF NOT EXISTS scout_players (
  season        INTEGER NOT NULL,
  player_id     TEXT    NOT NULL,
  name          TEXT    NOT NULL,
  team          TEXT    NOT NULL,
  conference    TEXT,
  position      TEXT    NOT NULL,
  jersey        TEXT,
  class_year    TEXT,
  height        REAL,
  weight        REAL,
  stars         INTEGER,
  recruit_rating REAL,
  poll_rank     INTEGER,          -- team's AP rank that week, NULL if unranked
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (season, player_id)
);
CREATE INDEX IF NOT EXISTS idx_scout_players_team ON scout_players (season, team);
CREATE INDEX IF NOT EXISTS idx_scout_players_conf ON scout_players (season, conference, position);

-- Per-week production. The spine of every hot/not and top-by-position query.
CREATE TABLE IF NOT EXISTS scout_week_stats (
  season     INTEGER NOT NULL,
  week       INTEGER NOT NULL,
  player_id  TEXT    NOT NULL,
  team       TEXT,
  opponent   TEXT,
  pass_yds   REAL DEFAULT 0, pass_td REAL DEFAULT 0, pass_int REAL DEFAULT 0,
  rush_car   REAL DEFAULT 0, rush_yds REAL DEFAULT 0, rush_td REAL DEFAULT 0,
  rec        REAL DEFAULT 0, rec_yds  REAL DEFAULT 0, rec_td  REAL DEFAULT 0,
  fum_lost   REAL DEFAULT 0,
  fpts       REAL DEFAULT 0,   -- same scoring as the fantasy league
  usage      REAL,             -- share of team's offensive opportunities
  ppa        REAL,             -- predicted points added, per play
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, week, player_id)
);
CREATE INDEX IF NOT EXISTS idx_scout_week_team ON scout_week_stats (season, week, team);
-- GET /api/scout/player/:id game log, and the latest-scored-week lookup behind
-- GET /api/scout/watchlist. The PK's leading (season, week) cannot serve either:
-- both fix player_id and leave week open, so without this they full-scan.
CREATE INDEX IF NOT EXISTS idx_scout_week_player ON scout_week_stats (season, player_id, week);
-- GET /api/scout/top: lets each per-position "ORDER BY fpts DESC LIMIT n" walk
-- the week backwards from the highest score and stop early instead of sorting
-- every scored row in the week.
CREATE INDEX IF NOT EXISTS idx_scout_week_fpts ON scout_week_stats (season, week, fpts);

-- Season-to-date rollup. Recomputed after each scoring run so the API never
-- has to aggregate 130 teams' worth of weeks on the fly.
CREATE TABLE IF NOT EXISTS scout_season_stats (
  season     INTEGER NOT NULL,
  player_id  TEXT    NOT NULL,
  team       TEXT,
  games      INTEGER DEFAULT 0,
  fpts       REAL DEFAULT 0,
  ppg        REAL DEFAULT 0,
  best       REAL DEFAULT 0,
  floor      REAL DEFAULT 0,
  boom       INTEGER DEFAULT 0,   -- games above the position's boom threshold
  usage_avg  REAL,
  ppa_avg    REAL,
  -- Trend columns, recomputed weekly. last3 vs prior3 is what drives hot/not.
  ppg_last3  REAL,
  ppg_prior3 REAL,
  trend      REAL,                -- ppg_last3 - ppg_prior3
  usage_last3  REAL,
  usage_prior3 REAL,
  usage_trend  REAL,
  -- Buy/sell: efficiency percentile minus production percentile, within position.
  buy_sell   REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, player_id)
);
-- GET /api/scout/hot?metric=fpts ordering.
CREATE INDEX IF NOT EXISTS idx_scout_season_trend ON scout_season_stats (season, trend);
-- GET /api/scout/hot?metric=usage ordering — the same query on the other
-- trend column, which was otherwise a full scan plus sort of the rollup.
CREATE INDEX IF NOT EXISTS idx_scout_season_usage ON scout_season_stats (season, usage_trend);

-- Upcoming-schedule difficulty, one row per team per week.
CREATE TABLE IF NOT EXISTS scout_schedule_strength (
  season       INTEGER NOT NULL,
  team         TEXT    NOT NULL,
  week         INTEGER NOT NULL,
  opponent     TEXT,
  home_away    TEXT,
  opp_def_sp   REAL,      -- opponent defensive SP+ (lower = better defense)
  opp_def_rank INTEGER,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (season, team, week)
);

-- ---------------------------------------------------------------------------
-- Per-person scouting. manager_id is the same identity the sign-in creates.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS scout_watchlist (
  manager_id INTEGER NOT NULL,
  season     INTEGER NOT NULL,
  player_id  TEXT    NOT NULL,
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (manager_id, season, player_id)
);

CREATE TABLE IF NOT EXISTS scout_notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id INTEGER NOT NULL,
  season     INTEGER NOT NULL,
  player_id  TEXT    NOT NULL,
  week       INTEGER,            -- NULL = a general note, not tied to one game
  grade      TEXT,               -- A+ .. F, or NULL for a note with no grade
  note       TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scout_notes_player ON scout_notes (manager_id, season, player_id, created_at);

-- Ingestion bookkeeping, so a run that dies partway resumes instead of
-- restarting and burning CFBD quota.
CREATE TABLE IF NOT EXISTS scout_ingest_log (
  season     INTEGER NOT NULL,
  job        TEXT    NOT NULL,   -- 'roster' | 'week' | 'usage' | 'ppa' | 'recruiting' | 'sched'
  scope      TEXT    NOT NULL,   -- team name, week number, or 'all'
  done_at    INTEGER NOT NULL,
  status     TEXT DEFAULT 'ok',
  detail     TEXT,
  PRIMARY KEY (season, job, scope)
);
