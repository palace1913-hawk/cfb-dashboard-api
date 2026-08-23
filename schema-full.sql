PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE teams (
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
CREATE TABLE games (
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
CREATE TABLE betting_games (
  id INTEGER PRIMARY KEY,
  season INTEGER NOT NULL,
  week INTEGER NOT NULL,
  home_team TEXT,
  home_score INTEGER,
  away_team TEXT,
  away_score INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE betting_lines (
  game_id INTEGER NOT NULL REFERENCES betting_games(id),
  provider TEXT NOT NULL,
  spread REAL,
  formatted_spread TEXT,
  over_under REAL,
  home_moneyline INTEGER,
  away_moneyline INTEGER,
  PRIMARY KEY (game_id, provider)
);
CREATE TABLE poll_ranks (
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
CREATE TABLE team_records (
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
CREATE TABLE team_stats (
  season INTEGER NOT NULL,
  team TEXT NOT NULL,
  conference TEXT,
  stat_name TEXT NOT NULL,
  stat_value REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, team, stat_name)
);
CREATE TABLE team_ppa (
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
CREATE TABLE team_ratings (
  season INTEGER NOT NULL,
  system TEXT NOT NULL,
  team TEXT NOT NULL,
  conference TEXT,
  rating REAL,
  ranking INTEGER,
  detail_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, system, team)
);
CREATE TABLE recruiting_players (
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
CREATE TABLE recruiting_teams (
  year INTEGER NOT NULL,
  rank INTEGER NOT NULL,
  team TEXT NOT NULL,
  points REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (year, team)
);
CREATE TABLE matchups (
  pair_key TEXT PRIMARY KEY,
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
CREATE TABLE scoreboard_live (
  id INTEGER PRIMARY KEY,
  season INTEGER, week INTEGER, season_type TEXT,
  start_date TEXT, status TEXT, period INTEGER, clock TEXT,
  situation TEXT, possession TEXT, last_play TEXT,
  home_id INTEGER, home_team TEXT, home_points INTEGER, home_win_prob REAL,
  away_id INTEGER, away_team TEXT, away_points INTEGER, away_win_prob REAL,
  venue_json TEXT, weather_json TEXT, betting_json TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE cache_meta (
  resource_key TEXT PRIMARY KEY,
  last_refreshed_at INTEGER NOT NULL,
  ttl_seconds INTEGER NOT NULL,
  status TEXT DEFAULT 'ok',
  last_error TEXT
);
CREATE TABLE game_media (
  game_id INTEGER PRIMARY KEY,
  tv TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE app_assets (name TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE pickem_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE pickem_players (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE pickem_slates (
  season INTEGER NOT NULL,
  week INTEGER NOT NULL,
  game_id INTEGER NOT NULL,
  home_team TEXT NOT NULL,
  away_team TEXT NOT NULL,
  home_rank INTEGER,
  away_rank INTEGER,
  start_date TEXT,
  spread REAL,
  formatted_spread TEXT,
  home_ml INTEGER,
  away_ml INTEGER,
  home_win_pts INTEGER NOT NULL DEFAULT 5,
  away_win_pts INTEGER NOT NULL DEFAULT 5,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (season, week, game_id)
);
CREATE TABLE pickem_picks (
  season INTEGER NOT NULL,
  week INTEGER NOT NULL,
  game_id INTEGER NOT NULL,
  player_id INTEGER NOT NULL,
  pick_team TEXT NOT NULL,
  points_awarded INTEGER,
  correct INTEGER,
  picked_at INTEGER NOT NULL,
  PRIMARY KEY (season, week, game_id, player_id)
);
CREATE TABLE ff_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE ff_managers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, draft_slot INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE ff_players (season INTEGER NOT NULL, player_id TEXT NOT NULL, name TEXT NOT NULL, team TEXT NOT NULL, position TEXT NOT NULL, jersey TEXT, poll_rank INTEGER, PRIMARY KEY (season, player_id));
CREATE TABLE ff_lineups (season INTEGER NOT NULL, week INTEGER NOT NULL, manager_id INTEGER NOT NULL, player_id TEXT NOT NULL, slot TEXT NOT NULL, PRIMARY KEY (season, week, manager_id, player_id));
CREATE TABLE ff_stats (season INTEGER NOT NULL, week INTEGER NOT NULL, player_id TEXT NOT NULL, team TEXT, pass_yds REAL DEFAULT 0, pass_td REAL DEFAULT 0, pass_int REAL DEFAULT 0, rush_yds REAL DEFAULT 0, rush_td REAL DEFAULT 0, rec REAL DEFAULT 0, rec_yds REAL DEFAULT 0, rec_td REAL DEFAULT 0, fum_lost REAL DEFAULT 0, points REAL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (season, week, player_id));
CREATE TABLE ff_matchups (season INTEGER NOT NULL, week INTEGER NOT NULL, home_manager INTEGER NOT NULL, away_manager INTEGER, home_points REAL, away_points REAL, final INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (season, week, home_manager));
CREATE TABLE ff_player_stats (
  season INTEGER NOT NULL, player_id TEXT NOT NULL, team TEXT, games INTEGER DEFAULT 0,
  pass_yds REAL DEFAULT 0, pass_td REAL DEFAULT 0, pass_int REAL DEFAULT 0,
  rush_yds REAL DEFAULT 0, rush_td REAL DEFAULT 0, rush_car REAL DEFAULT 0,
  rec REAL DEFAULT 0, rec_yds REAL DEFAULT 0, rec_td REAL DEFAULT 0, fum_lost REAL DEFAULT 0,
  fpts REAL DEFAULT 0, ppg REAL DEFAULT 0, best REAL DEFAULT 0, floor REAL DEFAULT 0,
  boom INTEGER DEFAULT 0, game_log TEXT,
  usage_overall REAL, usage_pass REAL, usage_rush REAL,
  ppa_avg REAL, ppa_total REAL, wepa REAL, wepa_plays INTEGER,
  stars INTEGER, recruit_rating REAL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, player_id));
CREATE TABLE ff_team_context (
  season INTEGER NOT NULL, team TEXT NOT NULL,
  sp_off_rating REAL, sp_off_rank INTEGER, pace REAL, run_rate REAL,
  talent REAL, returning_ppa REAL, returning_usage REAL,
  PRIMARY KEY (season, team));
CREATE TABLE ff_enrich_log (season INTEGER NOT NULL, team TEXT NOT NULL, done_at INTEGER NOT NULL, PRIMARY KEY (season, team));
CREATE TABLE ff_queue (season INTEGER NOT NULL, manager_id INTEGER NOT NULL, player_id TEXT NOT NULL, rank INTEGER NOT NULL, PRIMARY KEY (season, manager_id, player_id));
CREATE TABLE ff_squads (season INTEGER NOT NULL, block INTEGER NOT NULL, manager_id INTEGER NOT NULL, player_id TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (season, block, manager_id, player_id));
CREATE TABLE favorite_teams_bak_20260817(
  id INT,
  team TEXT,
  display_name TEXT,
  sort_order INT,
  added_at INT
);
CREATE TABLE IF NOT EXISTS "favorite_teams" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id INTEGER NOT NULL DEFAULT 1,
  team TEXT NOT NULL,
  display_name TEXT,
  sort_order INTEGER DEFAULT 0,
  added_at INTEGER NOT NULL,
  UNIQUE (manager_id, team)
);
CREATE TABLE scout_players (
  season INTEGER NOT NULL, player_id TEXT NOT NULL, name TEXT NOT NULL, team TEXT NOT NULL,
  conference TEXT, position TEXT NOT NULL, jersey TEXT, class_year TEXT, height REAL, weight REAL,
  stars INTEGER, recruit_rating REAL, poll_rank INTEGER, updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, player_id));
CREATE TABLE scout_week_stats (
  season INTEGER NOT NULL, week INTEGER NOT NULL, player_id TEXT NOT NULL, team TEXT, opponent TEXT,
  pass_yds REAL DEFAULT 0, pass_td REAL DEFAULT 0, pass_int REAL DEFAULT 0,
  rush_car REAL DEFAULT 0, rush_yds REAL DEFAULT 0, rush_td REAL DEFAULT 0,
  rec REAL DEFAULT 0, rec_yds REAL DEFAULT 0, rec_td REAL DEFAULT 0, fum_lost REAL DEFAULT 0,
  fpts REAL DEFAULT 0, usage REAL, ppa REAL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, week, player_id));
CREATE TABLE scout_season_stats (
  season INTEGER NOT NULL, player_id TEXT NOT NULL, team TEXT, games INTEGER DEFAULT 0,
  fpts REAL DEFAULT 0, ppg REAL DEFAULT 0, best REAL DEFAULT 0, floor REAL DEFAULT 0,
  boom INTEGER DEFAULT 0, usage_avg REAL, ppa_avg REAL,
  ppg_last3 REAL, ppg_prior3 REAL, trend REAL,
  usage_last3 REAL, usage_prior3 REAL, usage_trend REAL,
  buy_sell REAL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, player_id));
CREATE TABLE scout_schedule_strength (
  season INTEGER NOT NULL, team TEXT NOT NULL, week INTEGER NOT NULL, opponent TEXT,
  home_away TEXT, opp_def_sp REAL, opp_def_rank INTEGER, updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, team, week));
CREATE TABLE scout_watchlist (
  manager_id INTEGER NOT NULL, season INTEGER NOT NULL, player_id TEXT NOT NULL, added_at INTEGER NOT NULL,
  PRIMARY KEY (manager_id, season, player_id));
CREATE TABLE scout_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, manager_id INTEGER NOT NULL, season INTEGER NOT NULL,
  player_id TEXT NOT NULL, week INTEGER, grade TEXT, note TEXT, created_at INTEGER NOT NULL);
CREATE TABLE scout_ingest_log (
  season INTEGER NOT NULL, job TEXT NOT NULL, scope TEXT NOT NULL, done_at INTEGER NOT NULL,
  status TEXT DEFAULT 'ok', detail TEXT,
  PRIMARY KEY (season, job, scope));
CREATE TABLE cfp_rankings (
  season      INTEGER NOT NULL,
  week        INTEGER NOT NULL,
  source      TEXT    NOT NULL,        -- 'model' | 'ai'
  rank        INTEGER NOT NULL,
  school      TEXT    NOT NULL,
  conference  TEXT,
  score       REAL,                    -- model: composite. ai: NULL.
  prev_rank   INTEGER,                 -- same source, previous week
  delta       INTEGER,                 -- prev_rank - rank (positive = moved up)
  wins        INTEGER DEFAULT 0,
  losses      INTEGER DEFAULT 0,
  sos_rank    INTEGER,
  reason      TEXT,                    -- one plain-English line
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (season, week, source, school)
);
CREATE TABLE cfp_bracket (
  season      INTEGER NOT NULL,
  week        INTEGER NOT NULL,
  seed        INTEGER NOT NULL,        -- 1..12
  school      TEXT    NOT NULL,
  conference  TEXT,
  bid         TEXT    NOT NULL,
  model_rank  INTEGER,                 -- where the ranking had them
  bye         INTEGER DEFAULT 0,       -- 1 for seeds 1-4
  opponent    TEXT,                    -- first-round opponent, NULL if bye
  host        INTEGER DEFAULT 0,       -- 1 if hosting the first-round game
  -- 1 when this team's automatic bid rests on a PROJECTED conference title
  -- (i.e. they are their conference's highest-ranked team and the championship
  -- game has not been played). The page must label these as projections.
  -- If a database was created before this column existed, src/lib/cfp.ts
  -- detects its absence with PRAGMA table_info and writes without it; to add
  -- it in place: ALTER TABLE cfp_bracket ADD COLUMN projected INTEGER DEFAULT 0;
  projected   INTEGER DEFAULT 0,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (season, week, seed)
);
CREATE TABLE cfp_bubble (
  season INTEGER NOT NULL, week INTEGER NOT NULL, rank INTEGER NOT NULL,
  school TEXT NOT NULL, conference TEXT, note TEXT, updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, week, rank)
);
CREATE TABLE cfp_runs (
  season INTEGER NOT NULL, week INTEGER NOT NULL, source TEXT NOT NULL,
  status TEXT NOT NULL,                -- 'ok' | 'error' | 'skipped'
  model  TEXT,                         -- Workers AI model id used
  ms     INTEGER, detail TEXT, done_at INTEGER NOT NULL,
  PRIMARY KEY (season, week, source)
);
CREATE TABLE cfp_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE cfp_disagreements (
  season      INTEGER NOT NULL,
  week        INTEGER NOT NULL,
  school      TEXT    NOT NULL,
  model_rank  INTEGER NOT NULL,
  ai_rank     INTEGER NOT NULL,
  gap         INTEGER NOT NULL,
  favors      TEXT    NOT NULL,   -- 'model' | 'ai'
  explanation TEXT,               -- the AI arguing its case, 2-3 sentences
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (season, week, school)
);
CREATE TABLE espn_players (
  season        INTEGER NOT NULL,
  athlete_id    TEXT    NOT NULL,        -- ESPN's id, NOT CFBD's
  name          TEXT    NOT NULL,
  team_id       INTEGER NOT NULL,        -- matches teams.id — CFBD and ESPN share these
  team          TEXT,
  position      TEXT,
  jersey        TEXT,
  headshot_url  TEXT,
  -- Resolved CFBD player_id where a confident name+team match was found.
  -- NULL is normal and fine: it just means no headshot on that scouting card.
  scout_player_id TEXT,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (season, athlete_id)
);
CREATE TABLE injury_status (
  season      INTEGER NOT NULL,
  athlete_id  TEXT    NOT NULL,
  player      TEXT    NOT NULL,
  team        TEXT,
  position    TEXT,
  status      TEXT    NOT NULL,          -- 'out'|'doubtful'|'questionable'|'probable'|'active'
  detail      TEXT,                      -- injury type / comment where given
  source      TEXT    NOT NULL,          -- 'espn' | 'manual'
  first_seen  INTEGER NOT NULL,          -- when THIS status began
  last_seen   INTEGER NOT NULL,          -- last run that still saw it
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (season, athlete_id)
);
CREATE TABLE injury_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  season      INTEGER NOT NULL,
  week        INTEGER,                   -- best-effort week the change was seen in
  athlete_id  TEXT    NOT NULL,
  player      TEXT    NOT NULL,
  team        TEXT,
  position    TEXT,
  status      TEXT    NOT NULL,
  prev_status TEXT,                      -- NULL on first sighting
  detail      TEXT,
  source      TEXT    NOT NULL,
  observed_at INTEGER NOT NULL
);
CREATE TABLE news_items (
  id           TEXT PRIMARY KEY,         -- ESPN article id
  published_at INTEGER NOT NULL,
  headline     TEXT NOT NULL,
  description  TEXT,
  url          TEXT,
  image_url    TEXT,
  type         TEXT,                     -- 'Story' | 'Recap' | 'Preview' | ...
  team_ids     TEXT,                     -- comma-separated, from article categories
  athlete_ids  TEXT,                     -- comma-separated
  updated_at   INTEGER NOT NULL
);
CREATE TABLE betting_line_history (
  game_id        INTEGER NOT NULL,
  provider       TEXT    NOT NULL,
  observed_at    INTEGER NOT NULL,
  spread         REAL,
  over_under     REAL,
  home_moneyline INTEGER,
  away_moneyline INTEGER,
  PRIMARY KEY (game_id, provider, observed_at)
);
CREATE TABLE espn_ingest_log (
  season  INTEGER NOT NULL,
  job     TEXT    NOT NULL,              -- 'roster' | 'news' | 'lines'
  scope   TEXT    NOT NULL,
  done_at INTEGER NOT NULL,
  status  TEXT DEFAULT 'ok',
  detail  TEXT,
  PRIMARY KEY (season, job, scope)
);
CREATE TABLE transfer_portal (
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
CREATE TABLE team_adv_season (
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
CREATE TABLE team_adv_game (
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
CREATE TABLE scout_season_adj (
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
DELETE FROM sqlite_sequence;
CREATE INDEX idx_teams_conference ON teams(conference);
CREATE INDEX idx_games_season_week ON games(season, week);
CREATE INDEX idx_games_home ON games(home_id);
CREATE INDEX idx_games_away ON games(away_id);
CREATE INDEX idx_games_team_names ON games(home_team, away_team);
CREATE INDEX idx_betting_games_season_week ON betting_games(season, week);
CREATE INDEX idx_poll_ranks_lookup ON poll_ranks(season, week, poll);
CREATE INDEX idx_team_stats_by_stat ON team_stats(season, stat_name);
CREATE INDEX idx_team_ppa_off ON team_ppa(season, off_overall_ppa);
CREATE INDEX idx_team_ratings_leaderboard ON team_ratings(season, system, rating);
CREATE INDEX idx_recruiting_players_team ON recruiting_players(year, committed_to);
CREATE INDEX idx_recruiting_players_pos ON recruiting_players(year, position);
CREATE INDEX idx_scoreboard_live_status ON scoreboard_live(status);
CREATE INDEX idx_ff_players_pos ON ff_players(season, position, poll_rank);
CREATE INDEX idx_ff_squads_mgr ON ff_squads(season, block, manager_id);
CREATE INDEX idx_fav_mgr ON favorite_teams(manager_id, sort_order);
CREATE INDEX idx_scout_players_team ON scout_players (season, team);
CREATE INDEX idx_scout_players_conf ON scout_players (season, conference, position);
CREATE INDEX idx_scout_week_team ON scout_week_stats (season, week, team);
CREATE INDEX idx_scout_week_player ON scout_week_stats (season, player_id, week);
CREATE INDEX idx_scout_week_fpts ON scout_week_stats (season, week, fpts);
CREATE INDEX idx_scout_season_trend ON scout_season_stats (season, trend);
CREATE INDEX idx_scout_season_usage ON scout_season_stats (season, usage_trend);
CREATE INDEX idx_scout_notes_player ON scout_notes (manager_id, season, player_id, created_at);
CREATE INDEX idx_cfp_rank ON cfp_rankings (season, week, source, rank);
CREATE INDEX idx_cfp_school ON cfp_rankings (season, school, week);
CREATE INDEX idx_espn_players_team ON espn_players (season, team);
CREATE INDEX idx_espn_players_scout ON espn_players (season, scout_player_id);
CREATE INDEX idx_injury_team ON injury_status (season, team, status);
CREATE INDEX idx_injury_events_player ON injury_events (season, athlete_id, observed_at);
CREATE INDEX idx_injury_events_week ON injury_events (season, week, observed_at);
CREATE INDEX idx_news_published ON news_items (published_at DESC);
CREATE INDEX idx_line_hist_game ON betting_line_history (game_id, observed_at);
CREATE INDEX idx_portal_player ON transfer_portal (player_key, season);
CREATE INDEX idx_portal_dest ON transfer_portal (season, destination);
CREATE INDEX idx_portal_scout ON transfer_portal (scout_player_id);
CREATE INDEX idx_team_adv_season_team ON team_adv_season (team);
CREATE INDEX idx_team_adv_game_team ON team_adv_game (season, team, week);
CREATE INDEX idx_scout_season_adj_delta ON scout_season_adj (season, adj_delta);
