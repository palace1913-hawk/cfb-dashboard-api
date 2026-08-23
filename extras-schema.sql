-- ============================================================================
-- Five endpoints the app was not using.
-- Run with: npx wrangler d1 execute cfb-dashboard-db --remote --file=./extras-schema.sql
--
--   /calendar            real week boundaries, replacing a date-arithmetic guess
--   /games/weather       wind and precipitation per game
--   /teams/ats           against-the-spread records
--   /metrics/wp/pregame  pregame win probability per game
--   /ppa/players/games   per-game player PPA (no table: it corrects an existing
--                        column, scout_week_stats.ppa, which until now held a
--                        season-to-date snapshot stamped on the latest week)
--
-- Same defensive shape as adv-schema.sql: every value column is nullable and a
-- detail_json keeps the raw payload, so a renamed CFBD field costs one NULL
-- column rather than the row.
-- ============================================================================

-- The authoritative week boundaries for a season.
--
-- src/lib/week.ts estimates the current week from the calendar date with a
-- hard-coded "season starts Aug 23", and its own comment admits CFBD's real
-- boundaries move year to year. That estimate decides which week the fantasy
-- scorer scores and which week the live page shows. This table is the truth;
-- the estimate stays as the fallback for a season not yet ingested.
CREATE TABLE IF NOT EXISTS season_calendar (
  season       INTEGER NOT NULL,
  season_type  TEXT    NOT NULL,          -- 'regular' | 'postseason'
  week         INTEGER NOT NULL,
  first_game   TEXT,                      -- ISO timestamp of the week's first kickoff
  last_game    TEXT,                      -- ISO timestamp of the week's last kickoff
  detail_json  TEXT,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (season, season_type, week)
);

CREATE TABLE IF NOT EXISTS game_weather (
  game_id        INTEGER PRIMARY KEY,
  season         INTEGER,
  week           INTEGER,
  temperature    REAL,
  dew_point      REAL,
  humidity       REAL,
  precipitation  REAL,
  snowfall       REAL,
  wind_speed     REAL,
  wind_direction REAL,
  pressure       REAL,
  weather_condition TEXT,
  dome           INTEGER,                 -- 1 when the venue is indoors
  detail_json    TEXT,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_game_weather_week ON game_weather (season, week);

-- Against-the-spread records. One row per team per season.
--
-- Columns match the payload CFBD actually returns, verified against 2025:
--   { year, teamId, team, conference, games, atsWins, atsLosses, atsPushes,
--     avgCoverMargin }
-- There are NO over/under fields on this endpoint. An earlier version of this
-- file had ou_overs / ou_unders / ou_pushes columns that could never be
-- anything but NULL; see extras-migrate-ats.sql if that version was applied.
CREATE TABLE IF NOT EXISTS team_ats (
  season           INTEGER NOT NULL,
  team             TEXT    NOT NULL,
  conference       TEXT,
  games            INTEGER,
  ats_wins         INTEGER,
  ats_losses       INTEGER,
  ats_pushes       INTEGER,
  -- Average points by which this team beat the spread. Negative means they
  -- covered by less than nothing, i.e. they were a bad bet on average.
  avg_cover_margin REAL,
  detail_json      TEXT,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (season, team)
);

-- Pregame win probability, one row per game.
CREATE TABLE IF NOT EXISTS game_wp_pregame (
  game_id       INTEGER PRIMARY KEY,
  season        INTEGER,
  week          INTEGER,
  home_team     TEXT,
  away_team     TEXT,
  spread        REAL,
  home_win_prob REAL,                     -- 0..1
  detail_json   TEXT,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_game_wp_week ON game_wp_pregame (season, week);
