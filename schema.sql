-- cfb-dashboard-db schema
-- Already applied to the live D1 database via MCP tools when this project
-- was built. Kept here so the schema is reproducible (e.g. `npm run
-- db:schema` against a fresh database) and reviewable in source control.

CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY,
  school TEXT NOT NULL,
  mascot TEXT,
  abbreviation TEXT,
  conference TEXT,
  classification TEXT,
  color TEXT,
  alt_color TEXT,
  logo_url TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_teams_conference ON teams(conference);

CREATE TABLE IF NOT EXISTS games (
  id INTEGER PRIMARY KEY,
  season INTEGER NOT NULL,
  week INTEGER NOT NULL,
  season_type TEXT NOT NULL,
  start_date TEXT,
  start_time_tbd INTEGER DEFAULT 0,
  completed INTEGER DEFAULT 0,
  neutral_site INTEGER DEFAULT 0,
  conference_game INTEGER DEFAULT 0,
  venue TEXT,
  home_id INTEGER,
  home_team TEXT,
  home_conference TEXT,
  home_points INTEGER,
  home_postgame_win_prob REAL,
  home_pregame_elo INTEGER,
  home_postgame_elo INTEGER,
  away_id INTEGER,
  away_team TEXT,
  away_conference TEXT,
  away_points INTEGER,
  away_postgame_win_prob REAL,
  away_pregame_elo INTEGER,
  away_postgame_elo INTEGER,
  excitement_index REAL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_games_season_week ON games(season, week);
CREATE INDEX IF NOT EXISTS idx_games_home ON games(home_id);
CREATE INDEX IF NOT EXISTS idx_games_away ON games(away_id);
CREATE INDEX IF NOT EXISTS idx_games_team_names ON games(home_team, away_team);

CREATE TABLE IF NOT EXISTS betting_games (
  id INTEGER PRIMARY KEY,
  season INTEGER NOT NULL,
  week INTEGER NOT NULL,
  home_team TEXT,
  home_score INTEGER,
  away_team TEXT,
  away_score INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_betting_games_season_week ON betting_games(season, week);

CREATE TABLE IF NOT EXISTS betting_lines (
  game_id INTEGER NOT NULL REFERENCES betting_games(id),
  provider TEXT NOT NULL,
  spread REAL,
  formatted_spread TEXT,
  over_under REAL,
  home_moneyline INTEGER,
  away_moneyline INTEGER,
  PRIMARY KEY (game_id, provider)
);

CREATE TABLE IF NOT EXISTS poll_ranks (
  season INTEGER NOT NULL,
  week INTEGER NOT NULL,
  poll TEXT NOT NULL,
  is_final INTEGER DEFAULT 0,
  rank INTEGER NOT NULL,
  team_id INTEGER,
  school TEXT NOT NULL,
  conference TEXT,
  first_place_votes INTEGER DEFAULT 0,
  points INTEGER DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, week, poll, school)
);
CREATE INDEX IF NOT EXISTS idx_poll_ranks_lookup ON poll_ranks(season, week, poll);

CREATE TABLE IF NOT EXISTS team_records (
  season INTEGER NOT NULL,
  team_id INTEGER,
  team TEXT NOT NULL,
  classification TEXT,
  conference TEXT,
  expected_wins REAL,
  total_games INTEGER, total_wins INTEGER, total_losses INTEGER, total_ties INTEGER,
  conf_games INTEGER, conf_wins INTEGER, conf_losses INTEGER, conf_ties INTEGER,
  home_games INTEGER, home_wins INTEGER, home_losses INTEGER, home_ties INTEGER,
  away_games INTEGER, away_wins INTEGER, away_losses INTEGER, away_ties INTEGER,
  neutral_games INTEGER, neutral_wins INTEGER, neutral_losses INTEGER, neutral_ties INTEGER,
  reg_games INTEGER, reg_wins INTEGER, reg_losses INTEGER, reg_ties INTEGER,
  post_games INTEGER, post_wins INTEGER, post_losses INTEGER, post_ties INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, team)
);

CREATE TABLE IF NOT EXISTS team_stats (
  season INTEGER NOT NULL,
  team TEXT NOT NULL,
  conference TEXT,
  stat_name TEXT NOT NULL,
  stat_value REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, team, stat_name)
);
CREATE INDEX IF NOT EXISTS idx_team_stats_by_stat ON team_stats(season, stat_name);

CREATE TABLE IF NOT EXISTS team_ppa (
  season INTEGER NOT NULL,
  team TEXT NOT NULL,
  conference TEXT,
  off_overall_ppa REAL,
  def_overall_ppa REAL,
  offense_json TEXT NOT NULL,
  defense_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, team)
);
CREATE INDEX IF NOT EXISTS idx_team_ppa_off ON team_ppa(season, off_overall_ppa);

CREATE TABLE IF NOT EXISTS team_ratings (
  season INTEGER NOT NULL,
  system TEXT NOT NULL,          -- 'sp' | 'elo' | 'fpi' | 'srs'
  team TEXT NOT NULL,
  conference TEXT,
  rating REAL,
  ranking INTEGER,
  detail_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, system, team)
);
CREATE INDEX IF NOT EXISTS idx_team_ratings_leaderboard ON team_ratings(season, system, rating);

CREATE TABLE IF NOT EXISTS recruiting_players (
  id INTEGER PRIMARY KEY,
  year INTEGER NOT NULL,
  ranking INTEGER,
  name TEXT NOT NULL,
  school TEXT,
  committed_to TEXT,
  position TEXT,
  height REAL,
  weight REAL,
  stars INTEGER,
  rating REAL,
  city TEXT,
  state_province TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recruiting_players_team ON recruiting_players(year, committed_to);
CREATE INDEX IF NOT EXISTS idx_recruiting_players_pos ON recruiting_players(year, position);

CREATE TABLE IF NOT EXISTS recruiting_teams (
  year INTEGER NOT NULL,
  rank INTEGER NOT NULL,
  team TEXT NOT NULL,
  points REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (year, team)
);

CREATE TABLE IF NOT EXISTS matchups (
  pair_key TEXT PRIMARY KEY,     -- lowercased, alpha-sorted "team1|team2"
  team1 TEXT NOT NULL,
  team2 TEXT NOT NULL,
  start_year INTEGER,
  end_year INTEGER,
  team1_wins INTEGER,
  team2_wins INTEGER,
  ties INTEGER,
  games_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scoreboard_live (
  id INTEGER PRIMARY KEY,
  season INTEGER, week INTEGER, season_type TEXT,
  start_date TEXT, status TEXT, period INTEGER, clock TEXT,
  situation TEXT, possession TEXT, last_play TEXT,
  home_id INTEGER, home_team TEXT, home_points INTEGER, home_win_prob REAL,
  away_id INTEGER, away_team TEXT, away_points INTEGER, away_win_prob REAL,
  venue_json TEXT, weather_json TEXT, betting_json TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scoreboard_live_status ON scoreboard_live(status);

CREATE TABLE IF NOT EXISTS cache_meta (
  resource_key TEXT PRIMARY KEY,
  last_refreshed_at INTEGER NOT NULL,
  ttl_seconds INTEGER NOT NULL,
  status TEXT DEFAULT 'ok',
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS favorite_teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team TEXT NOT NULL UNIQUE,       -- must match CFBD `school` exactly
  display_name TEXT,
  sort_order INTEGER DEFAULT 0,
  added_at INTEGER NOT NULL
);
