-- ============================================================================
-- ESPN layer — free data the app was paying attention to nowhere.
-- Run: npx wrangler d1 execute cfb-dashboard-db --remote --file=./espn-schema.sql
--
-- Source is ESPN's undocumented public JSON. Two consequences shape every
-- table here: it can change or vanish without notice, so NOTHING the app
-- already does may depend on it; and ESPN athlete ids are NOT CFBD player ids,
-- so every join back into scout_players goes through a name+team match.
-- ============================================================================

-- Every FBS player as ESPN knows them. The reason this exists at all is the
-- headshot URL and the athlete id — the app has neither.
CREATE TABLE IF NOT EXISTS espn_players (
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
CREATE INDEX IF NOT EXISTS idx_espn_players_team ON espn_players (season, team);
CREATE INDEX IF NOT EXISTS idx_espn_players_scout ON espn_players (season, scout_player_id);

-- CURRENT injury status, one row per player. Overwritten each run.
CREATE TABLE IF NOT EXISTS injury_status (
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
CREATE INDEX IF NOT EXISTS idx_injury_team ON injury_status (season, team, status);

-- APPEND-ONLY history. One row per CHANGE, never overwritten.
--
-- This is the point of the whole feature: a player hurt in week 3, back in
-- week 5 and hurt again in week 9 is a fundamentally different prospect from
-- one hurt once, and a current-status table cannot show that. Recording only
-- transitions (not every poll) keeps it readable — a player who is out for six
-- weeks is two rows, not six hundred.
CREATE TABLE IF NOT EXISTS injury_events (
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
CREATE INDEX IF NOT EXISTS idx_injury_events_player ON injury_events (season, athlete_id, observed_at);
CREATE INDEX IF NOT EXISTS idx_injury_events_week ON injury_events (season, week, observed_at);

-- Player and team news, so a scouting card can show why somebody's usage moved.
CREATE TABLE IF NOT EXISTS news_items (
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
CREATE INDEX IF NOT EXISTS idx_news_published ON news_items (published_at DESC);

-- Betting line HISTORY. The betting cron already fetches lines every 3 hours
-- and then throws the previous values away by overwriting betting_lines.
-- Appending a snapshot instead costs one row per game per provider per run and
-- gives line movement for free — which is the paid feature everybody sells.
CREATE TABLE IF NOT EXISTS betting_line_history (
  game_id        INTEGER NOT NULL,
  provider       TEXT    NOT NULL,
  observed_at    INTEGER NOT NULL,
  spread         REAL,
  over_under     REAL,
  home_moneyline INTEGER,
  away_moneyline INTEGER,
  PRIMARY KEY (game_id, provider, observed_at)
);
CREATE INDEX IF NOT EXISTS idx_line_hist_game ON betting_line_history (game_id, observed_at);

-- Ingestion bookkeeping, same pattern as scout_ingest_log.
CREATE TABLE IF NOT EXISTS espn_ingest_log (
  season  INTEGER NOT NULL,
  job     TEXT    NOT NULL,              -- 'roster' | 'news' | 'lines'
  scope   TEXT    NOT NULL,
  done_at INTEGER NOT NULL,
  status  TEXT DEFAULT 'ok',
  detail  TEXT,
  PRIMARY KEY (season, job, scope)
);
