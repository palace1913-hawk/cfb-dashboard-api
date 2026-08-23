import { Hono } from "hono";
import { estimateCurrentWeek } from "../lib/week";
import {
  refreshScoutRosters,
  refreshScoutSchedule,
  refreshScoutUsageAndPpa,
  scoutIngestStatus,
} from "../lib/scout";
import { scoutStep } from "../cron/refreshScout";
import { refreshAdvancedSeason, refreshAdvancedGames } from "../lib/advanced";
import { rollupScoutAdjusted } from "../lib/scoutAdjusted";
import { verifyAdminKey } from "../lib/adminAuth";
import { refreshCalendar } from "../lib/calendar";
import { refreshWeather, refreshAts, refreshPregameWp } from "../lib/gameContext";

// Scouting Report — read-mostly views over the scout_* tables.
//
// These tables cover ALL of FBS (~138 teams, ~15k skill players), not the
// Top-25 fantasy pool, so the one rule that shapes every query in this file is:
// the API reads rollups, it never aggregates the whole league on the fly. The
// weekly job writes trend / usage_trend / buy_sell into scout_season_stats;
// hot/not and buy/sell sort and filter on those stored columns. Recomputing
// last3-vs-prior3 across 15k players inside a request would blow the Worker's
// CPU budget and hammer D1's row-read limit.
//
// Second rule: watchlist and notes are per-person. Every one of them is scoped
// by manager_id and the manager is validated against ff_managers first — the
// same shape the deployed favorites.ts uses. Without that, one person's notes
// leak into everyone's page and anyone can delete anyone's work.

export const scoutRoute = new Hono<{ Bindings: Env }>();

const POSITIONS = ["QB", "RB", "WR", "TE"] as const;
// Anything the UI sends that means "no position filter".
const POS_ANY = ["", "ALL", "ANY", "*"];
const GRADES = [
  "A+", "A", "A-", "B+", "B", "B-", "C+", "C", "C-", "D+", "D", "F",
];
const NOTE_MAX = 2000;
const LAST_WEEK = 15;
// The rollup only stores a 3-week window (ppg_last3 / ppg_prior3). See the
// `window` handling in /hot.
const ROLLUP_WINDOW = 3;

// What the per-week numbers actually mean.
//
// lib/scout.ts takes usage from /player/usage and ppa from /ppa/players/season.
// Both CFBD endpoints are SEASON-TO-DATE, and there is no per-week usage
// endpoint at all — so what lands in scout_week_stats.usage / .ppa is a
// season-to-date SNAPSHOT stamped onto that week's row, not that week's usage
// or that week's PPA. fpts is genuinely per-week.
//
// Consequences the UI has to respect:
//   - a game log's usage/ppa column is a running season figure, not a game
//     figure, and must be labelled as such;
//   - usage_trend is real but SMOOTHED (snapshot vs snapshot), so it lags a
//     true usage spike by a week or two;
//   - buy_sell falls back to points-per-unit-usage until the PPA job has run,
//     and is null before either job lands.
//
// Every response carrying a per-week usage or ppa ships this alongside, so the
// front-end can render the right label without hardcoding the caveat.
const STAT_BASIS = {
  fpts: "per_week",
  usage: "season_to_date_snapshot",
  ppa: "per_week",
  usage_trend: "smoothed_snapshot_delta",
  note: "ppa is a true per-week value from /ppa/players/games; usage is still a season-to-date snapshot stamped on each week's row, because CFBD has no per-week usage endpoint",
} as const;

// ---- small helpers -------------------------------------------------------

function r1(v: any): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}
function r2(v: any): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}
// Rollup columns are nullable by design (a player with one game has no
// prior3), so every read of them goes through this instead of assuming a
// number and emitting NaN into the JSON.
function numOrNull(v: any): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function intIn(v: any, def: number, min: number, max: number): number {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}
// Manager ids come off the query string or a JSON body and go straight into a
// WHERE clause; coerce hard so "3; DROP" can never become 3.
function managerIdOf(v: any): number | null {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n > 0 ? n : null;
}
function positionOf(v: any): { pos: string | null; bad: boolean } {
  const p = String(v ?? "").trim().toUpperCase();
  if (POS_ANY.includes(p)) return { pos: null, bad: false };
  if ((POSITIONS as readonly string[]).includes(p)) return { pos: p, bad: false };
  return { pos: null, bad: true };
}

// The deployed fantasy routes let ff_config override the season; keep the same
// precedence here so scouting and the league never disagree about the year.
async function seasonOf(env: Env): Promise<number> {
  const row = await env.DB.prepare(`SELECT value FROM ff_config WHERE key = 'season'`)
    .first<{ value: string }>()
    .catch(() => null);
  const n = Number(row?.value || env.CFBD_SEASON);
  return Number.isFinite(n) && n > 1900 ? Math.trunc(n) : new Date().getUTCFullYear();
}
// ?season= wins over config, but only if it parses as a plausible year.
async function seasonParam(c: any): Promise<number> {
  const q = c.req.query("season");
  if (q !== undefined && q !== "") {
    const n = Math.trunc(Number(q));
    if (Number.isFinite(n) && n >= 2000 && n <= 2100) return n;
  }
  return seasonOf(c.env);
}

// One place decides whether there is anything to show. Preseason (and after a
// failed ingest) scout_week_stats is empty: weeksPlayed 0, ready false. The
// page then renders its preseason state instead of a table of nothing.
async function readiness(env: Env, season: number) {
  const row = await env.DB
    .prepare(
      `SELECT COUNT(DISTINCT week) AS weeks, COALESCE(MAX(week), 0) AS latest
         FROM scout_week_stats WHERE season = ?`
    )
    .bind(season)
    .first<{ weeks: number; latest: number }>()
    .catch(() => null);
  const weeksPlayed = Number(row?.weeks ?? 0) || 0;
  const latestWeek = Number(row?.latest ?? 0) || 0;

  // estimateCurrentWeek() is a calendar guess — its own comment says it is
  // deliberately approximate and must never drive anything user-visible. So it
  // is ONLY consulted when scout_week_stats is empty and there is no data to
  // read. The moment a week is scored, the data decides.
  let currentWeek: number;
  let currentWeekSource: "data" | "estimate";
  if (latestWeek > 0) {
    currentWeek = latestWeek;
    currentWeekSource = "data";
  } else {
    currentWeekSource = "estimate";
    try {
      currentWeek = intIn(estimateCurrentWeek(season), 1, 1, LAST_WEEK);
    } catch {
      currentWeek = 1;
    }
  }
  // First week with no results yet — what a schedule/outlook view wants.
  const upcomingWeek = Math.min(LAST_WEEK, latestWeek > 0 ? latestWeek + 1 : currentWeek);

  return {
    season,
    currentWeek,
    currentWeekSource,
    upcomingWeek,
    weeksPlayed,
    latestWeek,
    ready: weeksPlayed > 0,
  };
}

// Routes that genuinely need scored weeks answer 503 (per the contract) but
// still hand back the ready flag and empty containers, so the front-end can
// tell "season hasn't started" apart from "the API fell over".
function notReady(c: any, season: number, extra: Record<string, unknown>) {
  return c.json(
    { error: "No scored weeks yet this season.", ready: false, season, ...extra },
    503
  );
}

// Reject unknown manager ids the way the deployed favorites.ts does: the id is
// the only identity the shared sign-in hands out, so an id that isn't in
// ff_managers is bad input, not an empty result set.
async function requireManager(env: Env, raw: any): Promise<{ id: number } | { err: string; status: 400 }> {
  const id = managerIdOf(raw);
  if (id === null) return { err: "manager_id is required", status: 400 };
  const m = await env.DB.prepare(`SELECT id FROM ff_managers WHERE id = ?`).bind(id).first<{ id: number }>();
  if (!m) return { err: "unknown manager_id", status: 400 };
  return { id };
}

async function playerExists(env: Env, season: number, playerId: string): Promise<boolean> {
  if (!playerId) return false;
  const p = await env.DB
    .prepare(`SELECT player_id FROM scout_players WHERE season = ? AND player_id = ?`)
    .bind(season, playerId)
    .first();
  return !!p;
}

// note_count / watched for a page of rows, in two queries total rather than a
// correlated subquery per row — /hot can return 30 rows and /top up to 200.
// The IN list is a run of "?" placeholders sized to the array; the ids
// themselves are always bound.
async function decorate(
  env: Env,
  season: number,
  managerId: number | null,
  rows: Array<Record<string, any>>
) {
  for (const r of rows) {
    r.note_count = 0;
    r.watched = false;
  }
  if (!managerId || !rows.length) return rows;

  const ids = [...new Set(rows.map(r => String(r.player_id)))].filter(Boolean);
  if (!ids.length) return rows;
  const marks = ids.map(() => "?").join(",");

  const [notes, watch] = await env.DB.batch<any>([
    env.DB.prepare(
      `SELECT player_id, COUNT(*) AS c FROM scout_notes
        WHERE manager_id = ? AND season = ? AND player_id IN (${marks})
        GROUP BY player_id`
    ).bind(managerId, season, ...ids),
    env.DB.prepare(
      `SELECT player_id FROM scout_watchlist
        WHERE manager_id = ? AND season = ? AND player_id IN (${marks})`
    ).bind(managerId, season, ...ids),
  ]);

  const counts = new Map<string, number>();
  for (const n of notes?.results || []) counts.set(String(n.player_id), Number(n.c) || 0);
  const watched = new Set<string>((watch?.results || []).map((w: any) => String(w.player_id)));
  for (const r of rows) {
    const id = String(r.player_id);
    r.note_count = counts.get(id) ?? 0;
    r.watched = watched.has(id);
  }
  return rows;
}

// "324 pass yds, 3 TD" / "5 rec, 78 yds, 1 TD". TDs only get qualified when a
// player did two things in a game, so the common case stays short.
function statLine(s: any): string {
  const n = (v: any) => Math.round(Number(v) || 0);
  const pass = n(s.pass_yds) || n(s.pass_td) || n(s.pass_int);
  const rush = n(s.rush_car) || n(s.rush_yds) || n(s.rush_td);
  const recv = n(s.rec) || n(s.rec_yds) || n(s.rec_td);
  const many = [pass, rush, recv].filter(Boolean).length > 1;
  const parts: string[] = [];
  if (pass) {
    const b = [`${n(s.pass_yds)} pass yds`];
    if (n(s.pass_td)) b.push(`${n(s.pass_td)} ${many ? "pass TD" : "TD"}`);
    if (n(s.pass_int)) b.push(`${n(s.pass_int)} INT`);
    parts.push(b.join(", "));
  }
  if (rush) {
    const b = [`${n(s.rush_car)} car`, `${n(s.rush_yds)} ${many ? "rush yds" : "yds"}`];
    if (n(s.rush_td)) b.push(`${n(s.rush_td)} ${many ? "rush TD" : "TD"}`);
    parts.push(b.join(", "));
  }
  if (recv) {
    const b = [`${n(s.rec)} rec`, `${n(s.rec_yds)} ${many ? "rec yds" : "yds"}`];
    if (n(s.rec_td)) b.push(`${n(s.rec_td)} ${many ? "rec TD" : "TD"}`);
    parts.push(b.join(", "));
  }
  if (n(s.fum_lost)) parts.push(`${n(s.fum_lost)} fum lost`);
  return parts.join(", ");
}

// The row shape /hot, /top and /watchlist all share.
function trendRow(r: any, metric: "fpts" | "usage") {
  const recent = metric === "usage" ? numOrNull(r.usage_last3) : numOrNull(r.ppg_last3);
  const prior = metric === "usage" ? numOrNull(r.usage_prior3) : numOrNull(r.ppg_prior3);
  const delta = metric === "usage" ? numOrNull(r.usage_trend) : numOrNull(r.trend);
  const round = metric === "usage" ? r2 : r1;
  return {
    player_id: String(r.player_id),
    name: r.name ?? "",
    team: r.team ?? "",
    position: r.position ?? "",
    conference: r.conference ?? null,
    recent: recent === null ? null : round(recent),
    prior: prior === null ? null : round(prior),
    // Prefer the stored delta; fall back to the difference only when both
    // halves are present, so a half-populated rollup shows null, not a lie.
    delta:
      delta !== null
        ? round(delta)
        : recent !== null && prior !== null
          ? round(recent - prior)
          : null,
    games: Number(r.games ?? 0) || 0,
    ppg: r1(r.ppg ?? 0),
    trend: numOrNull(r.trend) === null ? null : r1(r.trend),
    usage_trend: numOrNull(r.usage_trend) === null ? null : r2(r.usage_trend),
    buy_sell: numOrNull(r.buy_sell) === null ? null : r1(r.buy_sell),
  };
}

// ---- GET /meta -----------------------------------------------------------
// Never 503s: this is the route the page asks first to find out whether
// anything else is worth asking for.
scoutRoute.get("/meta", async (c) => {
  const season = await seasonParam(c);
  const meta = await readiness(c.env, season);

  const [confs, teams, poss] = await c.env.DB.batch<any>([
    c.env.DB.prepare(
      `SELECT DISTINCT conference FROM scout_players
        WHERE season = ? AND conference IS NOT NULL AND conference <> ''
        ORDER BY conference`
    ).bind(season),
    c.env.DB.prepare(
      `SELECT team, MAX(conference) AS conference FROM scout_players
        WHERE season = ? AND team IS NOT NULL AND team <> ''
        GROUP BY team ORDER BY team`
    ).bind(season),
    c.env.DB.prepare(
      `SELECT DISTINCT position FROM scout_players WHERE season = ? ORDER BY position`
    ).bind(season),
  ]);

  const positions = ((poss?.results || []) as any[])
    .map(p => String(p.position || "").toUpperCase())
    .filter(p => (POSITIONS as readonly string[]).includes(p));

  return c.json({
    season: meta.season,
    currentWeek: meta.currentWeek,
    // "data" once any week is scored; "estimate" only preseason. The UI should
    // not print a week number sourced from the estimate as fact.
    currentWeekSource: meta.currentWeekSource,
    upcomingWeek: meta.upcomingWeek,
    weeksPlayed: meta.weeksPlayed,
    latestWeek: meta.latestWeek,
    conferences: ((confs?.results || []) as any[]).map(r => r.conference),
    teams: ((teams?.results || []) as any[]).map(r => ({
      team: r.team,
      conference: r.conference ?? null,
    })),
    // Fall back to the canonical four if the roster table hasn't been
    // ingested yet — an empty filter dropdown is worse than a full one.
    positions: positions.length ? positions : [...POSITIONS],
    ready: meta.ready,
  });
});

// ---- GET /hot ------------------------------------------------------------
// Both directions in one response. Sorted entirely on the stored trend column;
// the only work per request is a filtered ORDER BY ... LIMIT.
scoutRoute.get("/hot", async (c) => {
  const season = await seasonParam(c);
  const meta = await readiness(c.env, season);

  const metric = c.req.query("metric") === "usage" ? "usage" : "fpts";
  const trendCol = metric === "usage" ? "s.usage_trend" : "s.trend";
  const scopeRaw = String(c.req.query("scope") || "all").toLowerCase();
  const scope = ["all", "conference", "team"].includes(scopeRaw) ? scopeRaw : "all";
  const conference = (c.req.query("conference") || "").trim();
  const team = (c.req.query("team") || "").trim();
  const { pos, bad } = positionOf(c.req.query("position"));
  if (bad) return c.json({ error: `position must be one of ${POSITIONS.join(", ")}` }, 400);
  if (scope === "conference" && !conference) {
    return c.json({ error: "conference is required when scope=conference" }, 400);
  }
  if (scope === "team" && !team) {
    return c.json({ error: "team is required when scope=team" }, 400);
  }

  const requestedWindow = intIn(c.req.query("window"), ROLLUP_WINDOW, 1, 6);
  const minGames = intIn(c.req.query("min_games"), 2, 0, 15);
  const limit = intIn(c.req.query("limit"), 15, 1, 50);
  const managerId = managerIdOf(c.req.query("manager_id"));

  const base = {
    season,
    // Always the last week with data; never the calendar estimate.
    week: meta.latestWeek || null,
    // Only a 3-week window is precomputed; see SCOUT-ROUTES-NOTES.md.
    window: ROLLUP_WINDOW,
    requested_window: requestedWindow,
    metric,
    scope,
    conference: conference || null,
    team: team || null,
    position: pos,
    min_games: minGames,
    ready: meta.ready,
    stat_basis: STAT_BASIS,
  };
  if (!meta.ready) return notReady(c, season, { ...base, hot: [], not: [] });

  // Filters live on scout_players, the sort on scout_season_stats. INNER JOIN
  // is deliberate: a player with no rollup row has no trend to rank, and
  // min_games (default 2) excludes the barely-played anyway.
  const where: string[] = ["s.season = ?", "COALESCE(s.games, 0) >= ?", `${trendCol} IS NOT NULL`];
  const binds: any[] = [season, minGames];
  if (conference) { where.push("p.conference = ?"); binds.push(conference); }
  if (team) { where.push("p.team = ?"); binds.push(team); }
  if (pos) { where.push("p.position = ?"); binds.push(pos); }

  const sql = (dir: "DESC" | "ASC") =>
    `SELECT p.player_id, p.name, p.team, p.conference, p.position,
            s.games, s.ppg, s.ppg_last3, s.ppg_prior3, s.trend,
            s.usage_last3, s.usage_prior3, s.usage_trend, s.buy_sell
       FROM scout_season_stats s
       JOIN scout_players p ON p.season = s.season AND p.player_id = s.player_id
      WHERE ${where.join(" AND ")}
      ORDER BY ${trendCol} ${dir}, s.ppg ${dir}, p.name ASC
      LIMIT ?`;

  const [hotRes, notRes] = await c.env.DB.batch<any>([
    c.env.DB.prepare(sql("DESC")).bind(...binds, limit),
    c.env.DB.prepare(sql("ASC")).bind(...binds, limit),
  ]);

  const hot = ((hotRes?.results || []) as any[]).map(r => trendRow(r, metric));
  const not = ((notRes?.results || []) as any[]).map(r => trendRow(r, metric));
  // Decorate both lists in one pass so it stays two queries, not four.
  await decorate(c.env, season, managerId, [...hot, ...not] as any[]);

  return c.json({ ...base, hot, not });
});

// ---- GET /top ------------------------------------------------------------
// Top N per position for one week.
//
// This used to be one statement with ROW_NUMBER() OVER (PARTITION BY position
// ORDER BY fpts DESC). That reads and sorts EVERY scored row for the week
// (~6-10k at full FBS) just to keep the top 10 of each group — the partitioned
// sort cannot be served by an index, so the LIMIT can never short-circuit.
//
// Instead: one small `ORDER BY fpts DESC LIMIT ?` per position, all four in a
// single db.batch() round trip (the same shape /hot uses for its two
// directions). Each one can walk idx_scout_week_fpts backwards from the top of
// the week and stop as soon as it has `limit` rows of that position, so the
// cost is bounded by what we actually return rather than by the size of the
// week.
//
// Note the ORDER BY is the bare `w.fpts`, not COALESCE(w.fpts, 0): wrapping
// the column in a function makes the index unusable for ordering, which is the
// whole point of doing it this way. The column is `REAL DEFAULT 0` so NULLs
// are not expected, and DESC sorts any that appear last regardless. COALESCE
// stays on the SELECTed copy so the JSON never carries a null fpts.
scoutRoute.get("/top", async (c) => {
  const season = await seasonParam(c);
  const meta = await readiness(c.env, season);

  const { pos, bad } = positionOf(c.req.query("position"));
  if (bad) return c.json({ error: `position must be one of ${POSITIONS.join(", ")}` }, 400);
  const conference = (c.req.query("conference") || "").trim();
  const team = (c.req.query("team") || "").trim();
  const limit = intIn(c.req.query("limit"), 10, 1, 50);
  const managerId = managerIdOf(c.req.query("manager_id"));

  // Default to the last week with data. estimateCurrentWeek() is never
  // consulted here — an approximate week number must not decide which week of
  // results a user is looking at.
  const week = c.req.query("week")
    ? intIn(c.req.query("week"), meta.latestWeek || 1, 1, LAST_WEEK)
    : meta.latestWeek;

  const wanted = pos ? [pos] : [...POSITIONS];
  const empty: Record<string, any[]> = {};
  for (const p of wanted) empty[p] = [];

  if (!meta.ready || !week) {
    return notReady(c, season, { week: week || null, byPosition: empty, stat_basis: STAT_BASIS });
  }

  // One statement per position; identical apart from the bound position.
  const stmts = wanted.map(position => {
    const where = ["w.season = ?", "w.week = ?", "p.position = ?"];
    const binds: any[] = [season, week, position];
    if (conference) { where.push("p.conference = ?"); binds.push(conference); }
    if (team) { where.push("p.team = ?"); binds.push(team); }
    return c.env.DB
      .prepare(
        `SELECT p.player_id, p.name, p.team, p.conference, p.position,
                COALESCE(w.fpts, 0) AS fpts, w.usage, w.ppa, w.opponent,
                w.pass_yds, w.pass_td, w.pass_int,
                w.rush_car, w.rush_yds, w.rush_td,
                w.rec, w.rec_yds, w.rec_td, w.fum_lost
           FROM scout_week_stats w
           JOIN scout_players p ON p.season = w.season AND p.player_id = w.player_id
          WHERE ${where.join(" AND ")}
          ORDER BY w.fpts DESC, p.name ASC
          LIMIT ?`
      )
      .bind(...binds, limit);
  });

  const res = await c.env.DB.batch<any>(stmts);

  const byPosition: Record<string, any[]> = { ...empty };
  const flat: any[] = [];
  wanted.forEach((position, i) => {
    const rows = (res[i]?.results || []) as any[];
    byPosition[position] = rows.map((r, idx) => {
      const row = {
        player_id: String(r.player_id),
        name: r.name ?? "",
        team: r.team ?? "",
        conference: r.conference ?? null,
        position: r.position ?? position,
        opponent: r.opponent ?? null,
        fpts: r1(r.fpts) ?? 0,
        line: statLine(r),
        // Season-to-date snapshots, NOT this week's figures — see STAT_BASIS.
        usage: numOrNull(r.usage) === null ? null : r2(r.usage),
        ppa: numOrNull(r.ppa) === null ? null : r2(r.ppa),
        rank: idx + 1,
      };
      flat.push(row);
      return row;
    });
  });
  await decorate(c.env, season, managerId, flat);

  return c.json({ season, week, ready: true, byPosition, stat_basis: STAT_BASIS });
});

// ---- GET /player/:playerId ----------------------------------------------
// Works before kickoff: bio and schedule come from tables the preseason job
// fills, so only gameLog and the season rollup go empty.
scoutRoute.get("/player/:playerId", async (c) => {
  const season = await seasonParam(c);
  const meta = await readiness(c.env, season);
  const playerId = String(c.req.param("playerId") || "").trim();
  if (!playerId) return c.json({ error: "player_id is required" }, 400);
  const managerId = managerIdOf(c.req.query("manager_id"));

  // LEFT JOIN: a player with zero games is still a real player worth a page.
  const row = await c.env.DB
    .prepare(
      `SELECT p.player_id, p.name, p.team, p.conference, p.position, p.jersey,
              p.class_year, p.height, p.weight, p.stars, p.recruit_rating, p.poll_rank,
              s.games, s.fpts, s.ppg, s.best, s.floor, s.boom, s.usage_avg, s.ppa_avg,
              s.ppg_last3, s.ppg_prior3, s.trend,
              s.usage_last3, s.usage_prior3, s.usage_trend, s.buy_sell,
              a.adj_ppg, a.adj_delta, a.opp_def_pct_avg, a.games_rated
         FROM scout_players p
         LEFT JOIN scout_season_stats s ON s.season = p.season AND s.player_id = p.player_id
         LEFT JOIN scout_season_adj  a ON a.season = p.season AND a.player_id = p.player_id
        WHERE p.season = ? AND p.player_id = ?`
    )
    .bind(season, playerId)
    .first<any>();
  if (!row) return c.json({ error: "unknown player" }, 404);

  const stmts = [
    c.env.DB.prepare(
      `SELECT week, opponent, fpts, usage, ppa,
              pass_yds, pass_td, pass_int, rush_car, rush_yds, rush_td,
              rec, rec_yds, rec_td, fum_lost
         FROM scout_week_stats
        WHERE season = ? AND player_id = ?
        ORDER BY week`
    ).bind(season, playerId),
    c.env.DB.prepare(
      `SELECT week, opponent, home_away, opp_def_sp, opp_def_rank
         FROM scout_schedule_strength
        WHERE season = ? AND team = ? AND week >= ?
        ORDER BY week`
    ).bind(season, row.team ?? "", meta.upcomingWeek),
  ];
  // Notes are private, so they only exist in the answer for the manager asking.
  if (managerId) {
    stmts.push(
      c.env.DB.prepare(
        `SELECT id, week, grade, note, created_at FROM scout_notes
          WHERE manager_id = ? AND season = ? AND player_id = ?
          ORDER BY created_at DESC, id DESC LIMIT 200`
      ).bind(managerId, season, playerId),
      c.env.DB.prepare(
        `SELECT player_id FROM scout_watchlist
          WHERE manager_id = ? AND season = ? AND player_id = ?`
      ).bind(managerId, season, playerId)
    );
  }
  const res = await c.env.DB.batch<any>(stmts);
  const logRows = (res[0]?.results || []) as any[];
  const schedRows = (res[1]?.results || []) as any[];
  const noteRows = managerId ? ((res[2]?.results || []) as any[]) : [];
  const watched = managerId ? ((res[3]?.results || []) as any[]).length > 0 : false;

  return c.json({
    // NB: the contract names the season ROLLUP "season"; the year is
    // "season_year" so both can be present without colliding.
    season_year: season,
    ready: meta.ready,
    stat_basis: STAT_BASIS,
    player: {
      player_id: String(row.player_id),
      name: row.name ?? "",
      team: row.team ?? "",
      conference: row.conference ?? null,
      position: row.position ?? "",
      jersey: row.jersey ?? null,
      class_year: row.class_year ?? null,
      height: numOrNull(row.height),
      weight: numOrNull(row.weight),
      stars: numOrNull(row.stars),
      recruit_rating: numOrNull(row.recruit_rating),
      poll_rank: numOrNull(row.poll_rank),
    },
    // Zeros rather than nulls for the counters, so the UI can render a card
    // before a snap has been played without null-checking every field.
    season: {
      games: Number(row.games ?? 0) || 0,
      fpts: r1(row.fpts ?? 0) ?? 0,
      ppg: r1(row.ppg ?? 0) ?? 0,
      best: r1(row.best ?? 0) ?? 0,
      floor: r1(row.floor ?? 0) ?? 0,
      boom: Number(row.boom ?? 0) || 0,
      usage_avg: numOrNull(row.usage_avg) === null ? null : r2(row.usage_avg),
      ppa_avg: numOrNull(row.ppa_avg) === null ? null : r2(row.ppa_avg),
      trend: numOrNull(row.trend) === null ? null : r1(row.trend),
      usage_trend: numOrNull(row.usage_trend) === null ? null : r2(row.usage_trend),
      buy_sell: numOrNull(row.buy_sell) === null ? null : r1(row.buy_sell),
      // Opponent-adjusted. adj_delta is the honest headline: positive means
      // the schedule has been hiding him, negative means it has been flattering
      // him. All null until the advanced-stats cron has run at least once.
      adj_ppg: numOrNull(row.adj_ppg) === null ? null : r1(row.adj_ppg),
      adj_delta: numOrNull(row.adj_delta) === null ? null : r1(row.adj_delta),
      opp_def_pct_avg: numOrNull(row.opp_def_pct_avg) === null ? null : r1(row.opp_def_pct_avg),
      games_rated: numOrNull(row.games_rated),
    },
    gameLog: logRows.map(g => ({
      week: Number(g.week) || 0,
      opponent: g.opponent ?? null,
      fpts: r1(g.fpts ?? 0) ?? 0,
      // usage is season-to-date as of this week (CFBD has no per-game usage
      // endpoint). ppa IS per-game now — /ppa/players/games replaced the
      // season-average snapshot, so these two columns no longer share a basis.
      usage: numOrNull(g.usage) === null ? null : r2(g.usage),
      ppa: numOrNull(g.ppa) === null ? null : r2(g.ppa),
      line: statLine(g),
    })),
    schedule: schedRows.map(s => ({
      week: Number(s.week) || 0,
      opponent: s.opponent ?? null,
      home_away: s.home_away ?? null,
      opp_def_sp: numOrNull(s.opp_def_sp) === null ? null : r1(s.opp_def_sp),
      opp_def_rank: numOrNull(s.opp_def_rank),
    })),
    notes: noteRows.map(n => ({
      id: Number(n.id),
      week: n.week === null || n.week === undefined ? null : Number(n.week),
      grade: n.grade ?? null,
      note: n.note ?? null,
      created_at: Number(n.created_at) || 0,
    })),
    watched,
  });
});

// ---- GET /adjusted -------------------------------------------------------
// Who the raw numbers are lying about, in both directions.
//
// `dir=under` (default) lists players whose production came against the
// toughest defences — their per-game average understates them. `dir=over`
// lists the opposite. This is the one view that cannot be reconstructed from
// the hot/not page, because hot/not ranks on production alone.
scoutRoute.get("/adjusted", async (c) => {
  const season = await seasonParam(c);
  const meta = await readiness(c.env, season);
  const dir = String(c.req.query("dir") || "under").toLowerCase() === "over" ? "over" : "under";
  const position = String(c.req.query("position") || "").trim().toUpperCase();
  const conference = String(c.req.query("conference") || "").trim();
  const minGames = Math.max(1, Number(c.req.query("min_games") || 2) || 2);
  const limit = Math.max(1, Math.min(100, Number(c.req.query("limit") || 25) || 25));

  const binds: any[] = [season, season, minGames];
  let where = `a.season = ? AND p.season = ? AND a.games_rated >= ? AND a.adj_delta IS NOT NULL`;
  if (position) { where += ` AND p.position = ?`; binds.push(position); }
  if (conference) { where += ` AND p.conference = ?`; binds.push(conference); }

  // ORDER BY is interpolated, not bound — but only ever from the two-value
  // ternary above, never from the raw query string.
  const order = dir === "over" ? "a.adj_delta ASC" : "a.adj_delta DESC";
  binds.push(limit);

  const { results } = await c.env.DB
    .prepare(
      `SELECT p.player_id, p.name, p.team, p.conference, p.position,
              a.games, a.games_rated, a.ppg, a.adj_ppg, a.adj_delta, a.opp_def_pct_avg
         FROM scout_season_adj a
         JOIN scout_players p ON p.season = a.season AND p.player_id = a.player_id
        WHERE ${where}
        ORDER BY ${order}
        LIMIT ?`
    )
    .bind(...binds)
    .all<any>();

  return c.json({
    season,
    dir,
    ready: meta.ready,
    players: (results || []).map(r => ({
      player_id: String(r.player_id),
      name: r.name,
      team: r.team,
      conference: r.conference ?? null,
      position: r.position ?? null,
      games: Number(r.games) || 0,
      games_rated: Number(r.games_rated) || 0,
      ppg: numOrNull(r.ppg) === null ? null : r1(r.ppg),
      adj_ppg: numOrNull(r.adj_ppg) === null ? null : r1(r.adj_ppg),
      adj_delta: numOrNull(r.adj_delta) === null ? null : r1(r.adj_delta),
      opp_def_pct_avg: numOrNull(r.opp_def_pct_avg) === null ? null : r1(r.opp_def_pct_avg),
    })),
  });
});

// ---- GET /schedule-strength ---------------------------------------------
// Reads the precomputed per-team-per-week table. Populated preseason, so this
// route works before a single game is scored and never needs the ready gate.
scoutRoute.get("/schedule-strength", async (c) => {
  const season = await seasonParam(c);
  const team = (c.req.query("team") || "").trim();
  if (!team) return c.json({ error: "team is required" }, 400);

  let from = intIn(c.req.query("from"), 1, 1, LAST_WEEK);
  let to = intIn(c.req.query("to"), LAST_WEEK, 1, LAST_WEEK);
  if (from > to) { const t = from; from = to; to = t; }

  const { results } = await c.env.DB
    .prepare(
      `SELECT week, opponent, home_away, opp_def_sp, opp_def_rank
         FROM scout_schedule_strength
        WHERE season = ? AND team = ? AND week BETWEEN ? AND ?
        ORDER BY week`
    )
    .bind(season, team, from, to)
    .all<any>();

  const rows = (results || []) as any[];
  if (!rows.length) {
    // Distinguish "team we've never heard of" (a typo in the query string)
    // from "team with no games in this week range" (a legitimate empty list).
    const known = await c.env.DB
      .prepare(`SELECT team FROM scout_players WHERE season = ? AND team = ? LIMIT 1`)
      .bind(season, team)
      .first();
    if (!known) return c.json({ error: "unknown team" }, 404);
  }

  // Average over the games that actually have a rank — a bye or an FCS
  // opponent has none, and counting it as 0 would fake an elite defense.
  const ranked = rows.map(r => numOrNull(r.opp_def_rank)).filter((n): n is number => n !== null);
  const avg = ranked.length ? ranked.reduce((a, b) => a + b, 0) / ranked.length : null;

  return c.json({
    season,
    team,
    from,
    to,
    games: rows.map(r => ({
      week: Number(r.week) || 0,
      opponent: r.opponent ?? null,
      home_away: r.home_away ?? null,
      opp_def_sp: numOrNull(r.opp_def_sp) === null ? null : r1(r.opp_def_sp),
      opp_def_rank: numOrNull(r.opp_def_rank),
    })),
    avg_opp_def_rank: avg === null ? null : r1(avg),
    ranked_games: ranked.length,
  });
});

// ---- GET /watchlist ------------------------------------------------------
// The watchlist doubles as the season tracker, so every watched player comes
// back whether or not he has played: LEFT JOIN onto the rollup, and no
// min_games filter.
scoutRoute.get("/watchlist", async (c) => {
  const season = await seasonParam(c);
  const mgr = await requireManager(c.env, c.req.query("manager_id"));
  if ("err" in mgr) return c.json({ error: mgr.err }, mgr.status);
  const metric = c.req.query("metric") === "usage" ? "usage" : "fpts";
  const meta = await readiness(c.env, season);

  const [listRes, latestRes, gradeRes] = await c.env.DB.batch<any>([
    c.env.DB.prepare(
      `SELECT p.player_id, p.name, p.team, p.conference, p.position, x.added_at,
              s.games, s.ppg, s.ppg_last3, s.ppg_prior3, s.trend,
              s.usage_last3, s.usage_prior3, s.usage_trend, s.buy_sell
         FROM scout_watchlist x
         JOIN scout_players p ON p.season = x.season AND p.player_id = x.player_id
         LEFT JOIN scout_season_stats s ON s.season = x.season AND s.player_id = x.player_id
        WHERE x.manager_id = ? AND x.season = ?
        ORDER BY s.trend IS NULL, s.trend DESC, p.name ASC`
    ).bind(mgr.id, season),
    // Most recent scored week per watched player, in one pass over the
    // manager's list rather than a subquery per row.
    c.env.DB.prepare(
      `SELECT w.player_id, w.week, w.fpts, w.opponent
         FROM scout_week_stats w
         JOIN scout_watchlist x ON x.season = w.season AND x.player_id = w.player_id
        WHERE x.manager_id = ? AND w.season = ?
          AND w.week = (SELECT MAX(w2.week) FROM scout_week_stats w2
                         WHERE w2.season = w.season AND w2.player_id = w.player_id)`
    ).bind(mgr.id, season),
    // Latest grade this manager gave each player, if any.
    c.env.DB.prepare(
      `SELECT n.player_id, n.grade FROM scout_notes n
        WHERE n.manager_id = ? AND n.season = ? AND n.grade IS NOT NULL
          AND n.created_at = (SELECT MAX(n2.created_at) FROM scout_notes n2
                               WHERE n2.manager_id = n.manager_id AND n2.season = n.season
                                 AND n2.player_id = n.player_id AND n2.grade IS NOT NULL)`
    ).bind(mgr.id, season),
  ]);

  const latest = new Map<string, any>();
  for (const l of (latestRes?.results || []) as any[]) {
    latest.set(String(l.player_id), {
      week: Number(l.week) || 0,
      fpts: r1(l.fpts ?? 0) ?? 0,
      opponent: l.opponent ?? null,
    });
  }
  const grades = new Map<string, string>();
  for (const g of (gradeRes?.results || []) as any[]) grades.set(String(g.player_id), String(g.grade));

  const players = ((listRes?.results || []) as any[]).map(r => {
    const row: any = trendRow(r, metric);
    row.added_at = Number(r.added_at) || 0;
    row.latest = latest.get(row.player_id) ?? null;
    row.grade = grades.get(row.player_id) ?? null;
    return row;
  });
  // watched is true by definition here; this fills in note_count.
  await decorate(c.env, season, mgr.id, players);
  for (const p of players) p.watched = true;

  return c.json({ manager_id: mgr.id, season, ready: meta.ready, metric, stat_basis: STAT_BASIS, players });
});

// ---- POST /watchlist -----------------------------------------------------
scoutRoute.post("/watchlist", async (c) => {
  const b = await c.req
    .json<{ manager_id?: number; player_id?: string; remove?: boolean }>()
    .catch(() => null);
  if (!b) return c.json({ error: "bad request body" }, 400);

  const season = await seasonOf(c.env);
  const mgr = await requireManager(c.env, b.manager_id);
  if ("err" in mgr) return c.json({ error: mgr.err }, mgr.status);

  const playerId = String(b.player_id ?? "").trim();
  if (!playerId) return c.json({ error: "player_id is required" }, 400);

  if (b.remove === true) {
    // A remove of something that was never there is a no-op, not an error —
    // the button is idempotent so a double-tap can't 404.
    await c.env.DB
      .prepare(`DELETE FROM scout_watchlist WHERE manager_id = ? AND season = ? AND player_id = ?`)
      .bind(mgr.id, season, playerId)
      .run();
    return c.json({ ok: true, watching: false });
  }

  if (!(await playerExists(c.env, season, playerId))) {
    return c.json({ error: "unknown player" }, 404);
  }
  await c.env.DB
    .prepare(
      `INSERT OR IGNORE INTO scout_watchlist (manager_id, season, player_id, added_at)
       VALUES (?, ?, ?, ?)`
    )
    .bind(mgr.id, season, playerId, Math.floor(Date.now() / 1000))
    .run();
  return c.json({ ok: true, watching: true });
});

// ---- POST /note ----------------------------------------------------------
scoutRoute.post("/note", async (c) => {
  const b = await c.req
    .json<{ manager_id?: number; player_id?: string; week?: number; grade?: string; note?: string }>()
    .catch(() => null);
  if (!b) return c.json({ error: "bad request body" }, 400);

  const season = await seasonOf(c.env);
  const mgr = await requireManager(c.env, b.manager_id);
  if ("err" in mgr) return c.json({ error: mgr.err }, mgr.status);

  const playerId = String(b.player_id ?? "").trim();
  if (!playerId) return c.json({ error: "player_id is required" }, 400);
  if (!(await playerExists(c.env, season, playerId))) {
    return c.json({ error: "unknown player" }, 404);
  }

  // NULL week = a general note, not tied to one game. Anything unparseable is
  // treated as "no week" rather than silently becoming week 1.
  let week: number | null = null;
  if (b.week !== undefined && b.week !== null && String(b.week) !== "") {
    const w = Math.trunc(Number(b.week));
    if (!Number.isFinite(w) || w < 1 || w > LAST_WEEK) {
      return c.json({ error: `week must be between 1 and ${LAST_WEEK}` }, 400);
    }
    week = w;
  }

  let grade: string | null = null;
  if (b.grade !== undefined && b.grade !== null && String(b.grade).trim() !== "") {
    const g = String(b.grade).trim().toUpperCase();
    if (!GRADES.includes(g)) {
      return c.json({ error: `grade must be one of ${GRADES.join(", ")}` }, 400);
    }
    grade = g;
  }

  const note = String(b.note ?? "").trim();
  if (note.length > NOTE_MAX) {
    return c.json({ error: `note is too long (max ${NOTE_MAX} characters)` }, 400);
  }
  if (!grade && !note) {
    return c.json({ error: "a grade or a note is required" }, 400);
  }

  const res: any = await c.env.DB
    .prepare(
      `INSERT INTO scout_notes (manager_id, season, player_id, week, grade, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(mgr.id, season, playerId, week, grade, note || null, Math.floor(Date.now() / 1000))
    .run();

  return c.json({ ok: true, id: res?.meta?.last_row_id ?? null });
});

// ---- DELETE /note/:id ----------------------------------------------------
// Owner-scoped. Reading the row first is what lets us tell "no such note"
// (404) from "not yours" (403) instead of answering ok:true to both.
scoutRoute.delete("/note/:id", async (c) => {
  const id = Math.trunc(Number(c.req.param("id")));
  if (!Number.isFinite(id) || id <= 0) return c.json({ error: "bad note id" }, 400);

  const mgr = await requireManager(c.env, c.req.query("manager_id"));
  if ("err" in mgr) return c.json({ error: mgr.err }, mgr.status);

  const row = await c.env.DB
    .prepare(`SELECT id, manager_id FROM scout_notes WHERE id = ?`)
    .bind(id)
    .first<{ id: number; manager_id: number }>();
  if (!row) return c.json({ error: "note not found" }, 404);
  if (Number(row.manager_id) !== mgr.id) {
    return c.json({ error: "that note belongs to someone else" }, 403);
  }

  // manager_id stays in the DELETE too: the check above is a read, and the
  // write must not depend on nothing having changed in between.
  await c.env.DB
    .prepare(`DELETE FROM scout_notes WHERE id = ? AND manager_id = ?`)
    .bind(id, mgr.id)
    .run();
  return c.json({ ok: true, id });
});

// ---- GET /notes ----------------------------------------------------------
scoutRoute.get("/notes", async (c) => {
  const season = await seasonParam(c);
  const mgr = await requireManager(c.env, c.req.query("manager_id"));
  if ("err" in mgr) return c.json({ error: mgr.err }, mgr.status);

  const playerId = (c.req.query("player_id") || "").trim();
  const limit = intIn(c.req.query("limit"), 200, 1, 500);

  const where = ["n.manager_id = ?", "n.season = ?"];
  const binds: any[] = [mgr.id, season];
  if (playerId) { where.push("n.player_id = ?"); binds.push(playerId); }

  // LEFT JOIN so a note survives its player dropping off the roster refresh.
  const { results } = await c.env.DB
    .prepare(
      `SELECT n.id, n.player_id, n.week, n.grade, n.note, n.created_at,
              p.name, p.team, p.position
         FROM scout_notes n
         LEFT JOIN scout_players p ON p.season = n.season AND p.player_id = n.player_id
        WHERE ${where.join(" AND ")}
        ORDER BY n.created_at DESC, n.id DESC
        LIMIT ?`
    )
    .bind(...binds, limit)
    .all<any>();

  return c.json({
    manager_id: mgr.id,
    season,
    notes: ((results || []) as any[]).map(n => ({
      id: Number(n.id),
      player_id: String(n.player_id),
      name: n.name ?? null,
      team: n.team ?? null,
      position: n.position ?? null,
      week: n.week === null || n.week === undefined ? null : Number(n.week),
      grade: n.grade ?? null,
      note: n.note ?? null,
      created_at: Number(n.created_at) || 0,
    })),
  });
});


// ---- GET /search ---------------------------------------------------------
// Find any player in the FBS pool by name or team. LEFT JOIN onto the rollup
// on purpose: in preseason NOBODY has a stats row, and an inner join would
// make the only browsable part of the app look empty while 4,700 players sit
// in the table. Ordering puts scored players first once there are any, then
// falls back to name so preseason results are still in a sensible order.
scoutRoute.get("/search", async (c) => {
  const season = await seasonParam(c);
  const q = (c.req.query("q") || "").trim();
  if (q.length < 2) return c.json({ players: [], note: "query too short" });

  const { pos, bad } = positionOf(c.req.query("position"));
  if (bad) return c.json({ error: `position must be one of: ${POSITIONS.join(", ")}` }, 400);

  const limit = intIn(c.req.query("limit"), 25, 1, 100);
  const managerId = managerIdOf(c.req.query("manager_id"));

  // LIKE with a bound parameter — the wildcards go in the value, never the SQL.
  // escape \ so a name containing % or _ can't turn into a wildcard scan.
  const like = "%" + q.replace(/[\\%_]/g, ch => "\\" + ch) + "%";

  const binds: any[] = [season, like, like];
  let where = `p.season = ? AND (p.name LIKE ? ESCAPE '\\' OR p.team LIKE ? ESCAPE '\\')`;
  if (pos) { where += ` AND p.position = ?`; binds.push(pos); }
  const conf = (c.req.query("conference") || "").trim();
  if (conf) { where += ` AND p.conference = ?`; binds.push(conf); }
  const team = (c.req.query("team") || "").trim();
  if (team) { where += ` AND p.team = ?`; binds.push(team); }
  binds.push(limit);

  const { results } = await c.env.DB.prepare(
    `SELECT p.player_id, p.name, p.team, p.conference, p.position, p.jersey,
            p.class_year, p.stars,
            s.games, s.ppg, s.ppg_last3, s.ppg_prior3, s.trend,
            s.usage_last3, s.usage_prior3, s.usage_trend, s.buy_sell
       FROM scout_players p
       LEFT JOIN scout_season_stats s ON s.season = p.season AND s.player_id = p.player_id
      WHERE ${where}
      ORDER BY s.ppg IS NULL, s.ppg DESC, p.name ASC
      LIMIT ?`
  ).bind(...binds).all<any>();

  const players = ((results || []) as any[]).map(r => {
    const row: any = trendRow(r, "fpts");
    row.jersey = r.jersey ?? null;
    row.class_year = r.class_year ?? null;
    row.stars = r.stars ?? null;
    return row;
  });
  await decorate(c.env, season, managerId, players);

  return c.json({ season, query: q, count: players.length, players, basis: STAT_BASIS });
});


// ---------------------------------------------------------------------------
// Admin — run an ingest job on demand.
//
// The ingest jobs are otherwise reachable only on their cron schedules, which
// means a failed Tuesday roster run would sit broken for a week with no way to
// retry it. This is the manual handle.
//
// Every job here is BOUNDED: one call does one batch and reports whether more
// work remains, so the caller polls rather than the Worker trying to do all of
// FBS inside one request and hitting the CPU ceiling. `passes` is capped hard
// for the same reason — the roster job issues one CFBD request per team, and a
// generous pass count is the easy way to blow both the subrequest limit and the
// CPU budget in a single request.
//
// Authenticated with the same `admin_key` from ff_config that the fantasy
// admin routes use. It stays gated because an open trigger lets anyone on the
// internet burn the CFBD quota.
// ---------------------------------------------------------------------------
const ADMIN_JOBS = ["rosters", "schedule", "usage", "advanced", "extras", "step"] as const;

scoutRoute.post("/admin/run", async (c) => {
  const b = await c.req.json<{
    admin_key?: string; job?: string; passes?: number; season?: number;
  }>().catch(() => null);

  if (!b || !(await verifyAdminKey(c.env, b.admin_key)).ok) {
    return c.json({ error: "bad organizer key" }, 403);
  }

  const job = String(b.job || "rosters");
  if (!(ADMIN_JOBS as readonly string[]).includes(job)) {
    return c.json({ error: `job must be one of: ${ADMIN_JOBS.join(", ")}` }, 400);
  }

  const season = b.season ? Math.trunc(Number(b.season)) : await seasonOf(c.env);
  const passes = intIn(b.passes, 1, 1, 4);

  const results: any[] = [];
  let complete = false;

  try {
    for (let i = 0; i < passes; i++) {
      if (job === "rosters") {
        const r = await refreshScoutRosters(c.env, season);
        results.push(r);
        complete = r.complete;
      } else if (job === "schedule") {
        const r = await refreshScoutSchedule(c.env, season);
        results.push(r);
        complete = r.complete;
      } else if (job === "usage") {
        const r = await refreshScoutUsageAndPpa(c.env, season);
        results.push(r);
        complete = r.complete;
      } else if (job === "extras") {
        // Calendar, weather, ATS and pregame win probability, on demand. Same
        // reason as "advanced": the CFBD field names in these four responses
        // are read from docs, not from a live call, so they get checked the
        // day they ship rather than the morning after.
        const calendar = await refreshCalendar(c.env, season);
        const weather = await refreshWeather(c.env, season);
        const ats = await refreshAts(c.env, season);
        const wp = await refreshPregameWp(c.env, season);
        results.push({ job: "extras", calendar, weather, ats, wp, complete: true });
        complete = true;
      } else if (job === "advanced") {
        // Opponent-adjusted ingest, on demand. Normally the nightly cron owns
        // this; the manual hook exists so the CFBD field mapping can be checked
        // the day it ships rather than the morning after.
        const teams = await refreshAdvancedSeason(c.env, season);
        const games = await refreshAdvancedGames(c.env, season);
        const adjusted = await rollupScoutAdjusted(c.env, season);
        results.push({ job: "advanced", teams, games, adjusted, complete: true });
        complete = true;
      } else {
        const out = await scoutStep(c.env, season);
        results.push({ job: out.phase, complete: out.caughtUp, ...(out.result || {}) });
        complete = out.caughtUp;
      }
      // Stop early rather than spending the remaining passes re-hitting a
      // scope that just failed — the next call gets a fresh CPU budget.
      const last = results[results.length - 1];
      if (complete || (last.errors && last.errors.length)) break;
    }
  } catch (e: any) {
    return c.json({
      error: "job threw", job, message: String(e?.message || e), results,
    }, 500);
  }

  return c.json({
    ok: true,
    job,
    season,
    passesRun: results.length,
    complete,
    cfbdCalls: results.reduce((n, r) => n + (r.cfbdCalls || 0), 0),
    processed: results.reduce((n, r) => n + (r.processed || 0), 0),
    skipped: results.reduce((n, r) => n + (r.skipped || 0), 0),
    errors: results.flatMap((r) => r.errors || []),
    status: await scoutIngestStatus(c.env, season),
  });
});

/** Read-only view of ingest state. Same key — it exposes failure details. */
scoutRoute.post("/admin/status", async (c) => {
  const b = await c.req.json<{ admin_key?: string; season?: number }>().catch(() => null);
  if (!b || !(await verifyAdminKey(c.env, b.admin_key)).ok) {
    return c.json({ error: "bad organizer key" }, 403);
  }
  const season = b?.season ? Math.trunc(Number(b.season)) : await seasonOf(c.env);
  return c.json(await scoutIngestStatus(c.env, season));
});
