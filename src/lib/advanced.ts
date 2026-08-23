// Opponent-adjusted team efficiency.
//
// CFBD publishes two feeds that already account for who you played:
//   /stats/season/advanced  — season-to-date adjusted efficiency, one call for
//                             every team
//   /ppa/games              — per-game adjusted PPA, one call per week
//
// Both are cheap (about 15 calls a month for a full season) and both feed the
// two places the app ranks things: computePowerRatings() in lib/cfp.ts and the
// scouting rollup in lib/scout.ts.
//
// DEFENSIVE PARSING. CFBD has renamed paths under this app twice already, and
// nested field names are just as liable to move as route names. So every field
// is read through pick(), which tries the shapes we know of and returns null
// rather than throwing, and the untouched payload is kept in detail_json. A
// rename costs one NULL column and shows up in the coverage log; it does not
// cost the row, the job, or the cron that called it.

import { cfbdFetch } from "./cfbd";
import { touch, markError } from "./cache";

export const TTL_ADV_SEASON = 20 * 3600; // daily cron, with slack
export const TTL_ADV_GAMES = 20 * 3600;

const nowSec = () => Math.floor(Date.now() / 1000);

function num(v: any): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/**
 * First dot-path that resolves to a finite number wins; null if none do.
 * Paths are tried in order, so put the shape CFBD documents first and the
 * fallbacks after it.
 */
export function pick(obj: any, ...paths: string[]): number | null {
  for (const path of paths) {
    let cur: any = obj;
    for (const key of path.split(".")) {
      if (cur === null || cur === undefined || typeof cur !== "object") {
        cur = undefined;
        break;
      }
      cur = cur[key];
    }
    const n = num(cur);
    if (n !== null) return n;
  }
  return null;
}

function str(v: any): string | null {
  if (typeof v === "string" && v.trim() !== "") return v.trim();
  return null;
}

/** Team name off a row, tolerating the handful of spellings CFBD uses. */
export function rowTeam(row: any): string | null {
  return str(row?.team) ?? str(row?.school) ?? str(row?.teamName) ?? null;
}

export interface AdvSeasonRow {
  team: string;
  conference: string | null;
  off_ppa: number | null;
  off_success_rate: number | null;
  off_explosiveness: number | null;
  off_line_yards: number | null;
  off_rush_ppa: number | null;
  off_pass_ppa: number | null;
  off_plays: number | null;
  off_drives: number | null;
  def_ppa: number | null;
  def_success_rate: number | null;
  def_explosiveness: number | null;
  def_line_yards: number | null;
  def_rush_ppa: number | null;
  def_pass_ppa: number | null;
  def_havoc: number | null;
  def_plays: number | null;
  def_drives: number | null;
}

export function mapAdvSeason(row: any): AdvSeasonRow | null {
  const team = rowTeam(row);
  if (!team) return null;
  return {
    team,
    conference: str(row?.conference),
    off_ppa: pick(row, "offense.ppa", "offense.overall", "offense.overall.ppa", "offense.pointsPerOpportunity"),
    off_success_rate: pick(row, "offense.successRate", "offense.success_rate"),
    off_explosiveness: pick(row, "offense.explosiveness"),
    off_line_yards: pick(row, "offense.lineYards", "offense.line_yards"),
    off_rush_ppa: pick(row, "offense.rushingPlays.ppa", "offense.rushing_plays.ppa", "offense.rushing.ppa"),
    off_pass_ppa: pick(row, "offense.passingPlays.ppa", "offense.passing_plays.ppa", "offense.passing.ppa"),
    off_plays: pick(row, "offense.plays"),
    off_drives: pick(row, "offense.drives"),
    def_ppa: pick(row, "defense.ppa", "defense.overall", "defense.overall.ppa"),
    def_success_rate: pick(row, "defense.successRate", "defense.success_rate"),
    def_explosiveness: pick(row, "defense.explosiveness"),
    def_line_yards: pick(row, "defense.lineYards", "defense.line_yards"),
    def_rush_ppa: pick(row, "defense.rushingPlays.ppa", "defense.rushing_plays.ppa", "defense.rushing.ppa"),
    def_pass_ppa: pick(row, "defense.passingPlays.ppa", "defense.passing_plays.ppa", "defense.passing.ppa"),
    def_havoc: pick(row, "defense.havoc.total", "defense.havocTotal", "defense.havoc_total"),
    def_plays: pick(row, "defense.plays"),
    def_drives: pick(row, "defense.drives"),
  };
}

export interface AdvGameRow {
  week: number;
  team: string;
  opponent: string | null;
  off_ppa: number | null;
  off_rush_ppa: number | null;
  off_pass_ppa: number | null;
  def_ppa: number | null;
  def_rush_ppa: number | null;
  def_pass_ppa: number | null;
}

export function mapAdvGame(row: any): AdvGameRow | null {
  const team = rowTeam(row);
  const week = pick(row, "week");
  if (!team || week === null) return null;
  return {
    week,
    team,
    opponent: str(row?.opponent),
    off_ppa: pick(row, "offense.overall", "offense.ppa"),
    off_rush_ppa: pick(row, "offense.rushing", "offense.rushingPlays.ppa"),
    off_pass_ppa: pick(row, "offense.passing", "offense.passingPlays.ppa"),
    def_ppa: pick(row, "defense.overall", "defense.ppa"),
    def_rush_ppa: pick(row, "defense.rushing", "defense.rushingPlays.ppa"),
    def_pass_ppa: pick(row, "defense.passing", "defense.passingPlays.ppa"),
  };
}

/**
 * How many of the numeric fields actually mapped, as a fraction. Logged after
 * every ingest: a sudden drop is the signal that CFBD renamed something, and
 * it shows up in `wrangler tail` instead of silently zeroing a ranking.
 */
export function coverage(rows: Array<Record<string, any>>): number {
  if (!rows.length) return 0;
  let seen = 0;
  let filled = 0;
  for (const r of rows) {
    for (const [k, v] of Object.entries(r)) {
      if (k === "team" || k === "conference" || k === "opponent" || k === "week") continue;
      seen++;
      if (v !== null && v !== undefined) filled++;
    }
  }
  return seen === 0 ? 0 : filled / seen;
}

const CHUNK = 50;

async function writeChunked(db: D1Database, stmts: D1PreparedStatement[]): Promise<number> {
  let written = 0;
  for (let i = 0; i < stmts.length; i += CHUNK) {
    const slice = stmts.slice(i, i + CHUNK);
    try {
      await db.batch(slice);
      written += slice.length;
    } catch (e) {
      console.error(`[advanced] batch failed at ${i}:`, e);
    }
  }
  return written;
}

/** Season-to-date opponent-adjusted efficiency for every team. One CFBD call. */
export async function refreshAdvancedSeason(env: Env, season: number | string): Promise<number> {
  const year = String(season);
  const key = `adv:season:${year}`;
  try {
    const raw = await cfbdFetch<any[]>(env, "/stats/season/advanced", {
      year,
      excludeGarbageTime: "false",
    });
    const rows = (Array.isArray(raw) ? raw : []).map(mapAdvSeason).filter((r): r is AdvSeasonRow => !!r);
    const ts = nowSec();
    const rawByTeam = new Map<string, any>();
    for (const r of Array.isArray(raw) ? raw : []) {
      const t = rowTeam(r);
      if (t) rawByTeam.set(t, r);
    }
    const stmts = rows.map((r) =>
      env.DB.prepare(
        `INSERT INTO team_adv_season (
           season, team, conference,
           off_ppa, off_success_rate, off_explosiveness, off_line_yards,
           off_rush_ppa, off_pass_ppa, off_plays, off_drives,
           def_ppa, def_success_rate, def_explosiveness, def_line_yards,
           def_rush_ppa, def_pass_ppa, def_havoc, def_plays, def_drives,
           detail_json, updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(season, team) DO UPDATE SET
           conference = excluded.conference,
           off_ppa = excluded.off_ppa, off_success_rate = excluded.off_success_rate,
           off_explosiveness = excluded.off_explosiveness, off_line_yards = excluded.off_line_yards,
           off_rush_ppa = excluded.off_rush_ppa, off_pass_ppa = excluded.off_pass_ppa,
           off_plays = excluded.off_plays, off_drives = excluded.off_drives,
           def_ppa = excluded.def_ppa, def_success_rate = excluded.def_success_rate,
           def_explosiveness = excluded.def_explosiveness, def_line_yards = excluded.def_line_yards,
           def_rush_ppa = excluded.def_rush_ppa, def_pass_ppa = excluded.def_pass_ppa,
           def_havoc = excluded.def_havoc, def_plays = excluded.def_plays, def_drives = excluded.def_drives,
           detail_json = excluded.detail_json, updated_at = excluded.updated_at`
      ).bind(
        Number(year), r.team, r.conference,
        r.off_ppa, r.off_success_rate, r.off_explosiveness, r.off_line_yards,
        r.off_rush_ppa, r.off_pass_ppa, r.off_plays, r.off_drives,
        r.def_ppa, r.def_success_rate, r.def_explosiveness, r.def_line_yards,
        r.def_rush_ppa, r.def_pass_ppa, r.def_havoc, r.def_plays, r.def_drives,
        JSON.stringify(rawByTeam.get(r.team) ?? {}), ts
      )
    );
    const written = await writeChunked(env.DB, stmts);
    console.log(`[advanced] season ${year}: ${written}/${rows.length} teams, field coverage ${(coverage(rows) * 100).toFixed(0)}%`);
    await touch(env.DB, key, TTL_ADV_SEASON);
    return written;
  } catch (e) {
    await markError(env.DB, key, e);
    throw e;
  }
}

/** Per-game adjusted PPA. One CFBD call per week, or one for the season when week is omitted. */
export async function refreshAdvancedGames(env: Env, season: number | string, week?: number): Promise<number> {
  const year = String(season);
  const key = `adv:games:${year}:${week ?? "all"}`;
  try {
    const raw = await cfbdFetch<any[]>(env, "/ppa/games", {
      year,
      week: week === undefined ? undefined : String(week),
      excludeGarbageTime: "false",
    });
    const rows = (Array.isArray(raw) ? raw : []).map(mapAdvGame).filter((r): r is AdvGameRow => !!r);
    const ts = nowSec();
    const stmts = rows.map((r) =>
      env.DB.prepare(
        `INSERT INTO team_adv_game (
           season, week, team, opponent,
           off_ppa, off_rush_ppa, off_pass_ppa,
           def_ppa, def_rush_ppa, def_pass_ppa,
           detail_json, updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(season, week, team) DO UPDATE SET
           opponent = excluded.opponent,
           off_ppa = excluded.off_ppa, off_rush_ppa = excluded.off_rush_ppa, off_pass_ppa = excluded.off_pass_ppa,
           def_ppa = excluded.def_ppa, def_rush_ppa = excluded.def_rush_ppa, def_pass_ppa = excluded.def_pass_ppa,
           detail_json = excluded.detail_json, updated_at = excluded.updated_at`
      ).bind(
        Number(year), r.week, r.team, r.opponent,
        r.off_ppa, r.off_rush_ppa, r.off_pass_ppa,
        r.def_ppa, r.def_rush_ppa, r.def_pass_ppa,
        null, ts
      )
    );
    const written = await writeChunked(env.DB, stmts);
    console.log(`[advanced] games ${year} week ${week ?? "all"}: ${written}/${rows.length} rows, field coverage ${(coverage(rows) * 100).toFixed(0)}%`);
    await touch(env.DB, key, TTL_ADV_GAMES);
    return written;
  } catch (e) {
    await markError(env.DB, key, e);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Consumers
// ---------------------------------------------------------------------------

export interface AdvEfficiency {
  team: string;
  offPpa: number | null;
  defPpa: number | null;
  /** off_ppa - def_ppa. Defence is points ALLOWED, so subtracting is correct. */
  net: number | null;
  defSuccessRate: number | null;
  defHavoc: number | null;
}

/**
 * Read the adjusted-efficiency table into a Map keyed by team.
 *
 * Returns an EMPTY map rather than throwing if the table does not exist yet —
 * this is loaded inside cfp's Promise.all, where one rejection would take down
 * the whole model run. A missing table must degrade the ranking, never kill it.
 */
export async function loadAdvEfficiency(db: D1Database, season: number): Promise<Map<string, AdvEfficiency>> {
  const out = new Map<string, AdvEfficiency>();
  try {
    const { results } = await db
      .prepare(
        `SELECT team, off_ppa, def_ppa, def_success_rate, def_havoc
           FROM team_adv_season WHERE season = ?`
      )
      .bind(season)
      .all<any>();
    for (const r of results || []) {
      const offPpa = num(r.off_ppa);
      const defPpa = num(r.def_ppa);
      out.set(r.team, {
        team: r.team,
        offPpa,
        defPpa,
        net: offPpa !== null && defPpa !== null ? offPpa - defPpa : null,
        defSuccessRate: num(r.def_success_rate),
        defHavoc: num(r.def_havoc),
      });
    }
  } catch (e) {
    console.warn(`[advanced] loadAdvEfficiency unavailable, continuing without it:`, e);
  }
  return out;
}

/**
 * Convert a raw metric into a 0-100 percentile across the supplied field.
 * Used to put PPA (roughly -0.4 to +0.5) on the same footing as SP+ (-30 to
 * +30) before the two are blended, so neither scale silently dominates.
 */
export function toPercentiles(values: Map<string, number | null>): Map<string, number> {
  const pairs = [...values.entries()].filter((p): p is [string, number] => p[1] !== null && Number.isFinite(p[1]));
  const out = new Map<string, number>();
  if (pairs.length < 2) return out;
  const sorted = [...pairs].sort((a, b) => a[1] - b[1]);
  const n = sorted.length;
  // mid-rank percentile, so ties share a value and the field spans 0..100
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && sorted[j + 1][1] === sorted[i][1]) j++;
    const midRank = (i + j) / 2;
    const pct = n === 1 ? 50 : (midRank / (n - 1)) * 100;
    for (let k = i; k <= j; k++) out.set(sorted[k][0], pct);
    i = j + 1;
  }
  return out;
}
