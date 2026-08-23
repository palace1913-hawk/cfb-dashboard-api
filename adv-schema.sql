-- ============================================================================
-- Opponent-adjusted efficiency — schema additions
-- Run with: npx wrangler d1 execute cfb-dashboard-db --remote --file=./adv-schema.sql
--
-- WHY THIS EXISTS
-- Every ranking the app produces (CFP model, hot/not, top players by position)
-- has until now leaned on raw season stats plus SP+/FPI. Raw stats do not know
-- who you played: 500 yards against a bad defense counts the same as 300
-- against a good one. CFBD's /stats/season/advanced and /ppa/games are already
-- opponent-adjusted, so this stores them once and lets both the CFP model and
-- the scouting rollup read from the same place.
--
-- Every numeric column is NULLABLE on purpose. CFBD has renamed fields under
-- us before (/games/betting -> /lines, /scoreboard/games -> /scoreboard), so
-- the parser stores what it recognises and leaves the rest NULL rather than
-- dropping the row. detail_json keeps the untouched payload so a mis-mapped
-- column can be recovered later without re-fetching a season of data.
-- ============================================================================

CREATE TABLE IF NOT EXISTS team_adv_season (
  season            INTEGER NOT NULL,
  team              TEXT    NOT NULL,
  conference        TEXT,

  -- Offense. Higher is better across the board.
  off_ppa           REAL,   -- predicted points added per play
  off_success_rate  REAL,
  off_explosiveness REAL,
  off_line_yards    REAL,
  off_rush_ppa      REAL,
  off_pass_ppa      REAL,
  off_plays         INTEGER,
  off_drives        INTEGER,

  -- Defense. These are values ALLOWED, so LOWER is better — the opposite
  -- convention from the offense columns. Anything computing a net figure must
  -- subtract, not add. Same sign trap as scout_schedule_strength.opp_def_sp.
  def_ppa           REAL,
  def_success_rate  REAL,
  def_explosiveness REAL,
  def_line_yards    REAL,
  def_rush_ppa      REAL,
  def_pass_ppa      REAL,
  def_havoc         REAL,   -- havoc rate: higher IS better for the defense
  def_plays         INTEGER,
  def_drives        INTEGER,

  detail_json       TEXT,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (season, team)
);
CREATE INDEX IF NOT EXISTS idx_team_adv_season_team ON team_adv_season (team);

-- Per-game opponent-adjusted PPA, from /ppa/games. One row per team per game,
-- so a team's week-by-week trajectory is queryable without re-deriving it from
-- box scores.
CREATE TABLE IF NOT EXISTS team_adv_game (
  season       INTEGER NOT NULL,
  week         INTEGER NOT NULL,
  team         TEXT    NOT NULL,
  opponent     TEXT,
  off_ppa      REAL,
  off_rush_ppa REAL,
  off_pass_ppa REAL,
  def_ppa      REAL,   -- allowed; lower is better
  def_rush_ppa REAL,
  def_pass_ppa REAL,
  detail_json  TEXT,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (season, week, team)
);
CREATE INDEX IF NOT EXISTS idx_team_adv_game_team ON team_adv_game (season, team, week);

-- Opponent-adjusted player production. Kept in its own table rather than as
-- extra columns on scout_season_stats: SQLite's ALTER TABLE ADD COLUMN has no
-- IF NOT EXISTS, so re-running this file after a column already existed would
-- abort the whole script partway through. A separate table is re-runnable.
CREATE TABLE IF NOT EXISTS scout_season_adj (
  season           INTEGER NOT NULL,
  player_id        TEXT    NOT NULL,
  team             TEXT,
  games            INTEGER NOT NULL,
  ppg              REAL,   -- unadjusted, restated here so the two sit side by side
  adj_ppg          REAL,   -- ppg after weighting each game by the defence faced
  adj_delta        REAL,   -- adj_ppg - ppg. Positive = the schedule was hiding him.
  opp_def_pct_avg  REAL,   -- mean defensive-strength percentile faced, 100 = toughest
  games_rated      INTEGER NOT NULL,  -- games where the opponent's defence was known
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (season, player_id)
);
CREATE INDEX IF NOT EXISTS idx_scout_season_adj_delta ON scout_season_adj (season, adj_delta);
