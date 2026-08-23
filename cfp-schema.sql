-- ============================================================================
-- CFP Projection — schema
-- Run: npx wrangler d1 execute cfb-dashboard-db --remote --file=./cfp-schema.sql
-- Additive only. Nothing here is read by the existing features.
-- ============================================================================

-- One row per team per week per source. `source` is 'model' or 'ai', so the
-- two rankings live in the same shape and the page can diff them trivially.
CREATE TABLE IF NOT EXISTS cfp_rankings (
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
CREATE INDEX IF NOT EXISTS idx_cfp_rank ON cfp_rankings (season, week, source, rank);
-- Serves GET /api/cfp/history, which filters (season, school) — a prefix of
-- neither the primary key nor idx_cfp_rank, so without this it table-scans.
CREATE INDEX IF NOT EXISTS idx_cfp_school ON cfp_rankings (season, school, week);

-- The 12-team field under 2026 rules, rebuilt each week from the MODEL ranking.
-- bid: 'champ' (one of the four Power Four champions, or projected champion),
--      'g6'    (highest-ranked Group of Six team — one guaranteed spot),
--      'atlarge'.
CREATE TABLE IF NOT EXISTS cfp_bracket (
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

-- First team out, and anyone with a live case. Fuels the "bubble" strip.
CREATE TABLE IF NOT EXISTS cfp_bubble (
  season INTEGER NOT NULL, week INTEGER NOT NULL, rank INTEGER NOT NULL,
  school TEXT NOT NULL, conference TEXT, note TEXT, updated_at INTEGER NOT NULL,
  PRIMARY KEY (season, week, rank)
);

-- Where the two rankings disagree, and the AI's argument for its own side.
-- Written after BOTH rankings exist, so it is a third pass, not part of either.
CREATE TABLE IF NOT EXISTS cfp_disagreements (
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

-- Run log: what ran, whether the AI answered, how long, what it cost.
CREATE TABLE IF NOT EXISTS cfp_runs (
  season INTEGER NOT NULL, week INTEGER NOT NULL, source TEXT NOT NULL,
  status TEXT NOT NULL,                -- 'ok' | 'error' | 'skipped'
  model  TEXT,                         -- Workers AI model id used
  ms     INTEGER, detail TEXT, done_at INTEGER NOT NULL,
  PRIMARY KEY (season, week, source)
);

-- Tunables, so weights can change without a deploy.
CREATE TABLE IF NOT EXISTS cfp_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT OR IGNORE INTO cfp_config (key, value) VALUES
  ('ai_model',        '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
  ('ai_enabled',      '1'),
  ('preseason_decay', '5'),   -- weeks over which the preseason poll fades out
  ('margin_cap',      '21'),  -- margin of victory credited, capped
  ('road_bonus',      '2.0'),
  ('quality_win',     '6.0'), -- beating a top-25 team
  ('bad_loss',        '9.0'); -- losing to a team outside the top 60
