// Opponent-adjusted player production.
//
// scout_season_stats.ppg answers "how many fantasy points a game did he score".
// It cannot answer "against whom", and in college football that gap is enormous:
// the same back can face the best defence in the country one week and an FCS
// opponent the next. Two players at 15.0 ppg are not the same player.
//
// This weights every game by the strength of the defence faced, using the
// opponent-adjusted defensive PPA already ingested into team_adv_season, and
// stores the result beside the raw figure so both are visible. It makes ZERO
// CFBD calls — everything it needs is already in D1.

import { toPercentiles } from "./advanced";

/** Widest the adjustment can move a single game, either way. */
export const ADJ_SPAN = 0.2;

export interface WeekFpts {
  player_id: string;
  team: string | null;
  opponent: string | null;
  fpts: number | null;
}

/**
 * Defensive strength as a 0-100 percentile, 100 = toughest defence to score on.
 *
 * def_ppa is points ALLOWED per play, so a LOW value is a GOOD defence. The
 * values are negated before ranking, which is the entire reason this is a
 * named function rather than an inline call — getting the sign wrong here
 * would invert every adjustment in the table and still look plausible.
 */
export function defenseStrengthPct(defPpaByTeam: Map<string, number | null>): Map<string, number> {
  const negated = new Map<string, number | null>();
  for (const [team, v] of defPpaByTeam) negated.set(team, v === null ? null : -v);
  return toPercentiles(negated);
}

/**
 * Multiplier applied to one game's fantasy points.
 *
 * Facing the toughest defence in the field is worth ADJ_SPAN more than the
 * raw number; the softest, that much less. An unknown opponent returns exactly
 * 1 — an unrated game must not quietly count as an average one, it must count
 * as itself.
 */
export function opponentMultiplier(defPct: number | null | undefined): number {
  if (defPct === null || defPct === undefined || !Number.isFinite(defPct)) return 1;
  const clamped = Math.max(0, Math.min(100, defPct));
  return 1 - ADJ_SPAN + (2 * ADJ_SPAN * clamped) / 100;
}

export interface AdjResult {
  games: number;
  gamesRated: number;
  ppg: number | null;
  adjPpg: number | null;
  adjDelta: number | null;
  oppDefPctAvg: number | null;
}

/**
 * Roll a player's weekly lines into raw and adjusted per-game averages.
 *
 * A game with no fantasy row is not a zero — it is a game he did not play, and
 * averaging zeros in would punish a healthy scratch as though he had been shut
 * out. Only rows that exist are counted, matching how ppg is computed upstream.
 */
export function adjustedPpg(rows: WeekFpts[], defPct: Map<string, number>): AdjResult {
  const played = rows.filter(r => r.fpts !== null && r.fpts !== undefined);
  const games = played.length;
  if (games === 0) {
    return { games: 0, gamesRated: 0, ppg: null, adjPpg: null, adjDelta: null, oppDefPctAvg: null };
  }
  let total = 0;
  let adjTotal = 0;
  let rated = 0;
  let pctSum = 0;
  for (const r of played) {
    const f = Number(r.fpts);
    total += f;
    const pct = r.opponent ? defPct.get(r.opponent) : undefined;
    if (pct !== undefined) {
      rated++;
      pctSum += pct;
    }
    adjTotal += f * opponentMultiplier(pct ?? null);
  }
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const ppg = round2(total / games);
  const adjPpg = round2(adjTotal / games);
  return {
    games,
    gamesRated: rated,
    ppg,
    adjPpg,
    adjDelta: round2(adjPpg - ppg),
    oppDefPctAvg: rated > 0 ? round2(pctSum / rated) : null,
  };
}

const CHUNK = 50;

/**
 * Recompute scout_season_adj for a season. Local D1 only, no CFBD calls.
 *
 * Returns 0 rather than throwing when team_adv_season is empty or absent: on a
 * database where adv-schema.sql has not been applied, or before the first
 * advanced-stats cron has run, the correct behaviour is to leave the table
 * untouched and let the raw figures stand.
 */
export async function rollupScoutAdjusted(env: Env, season: number): Promise<number> {
  const db = env.DB;

  let defRows: any[] = [];
  try {
    const r = await db
      .prepare(`SELECT team, def_ppa FROM team_adv_season WHERE season = ? AND def_ppa IS NOT NULL`)
      .bind(season)
      .all<any>();
    defRows = r.results || [];
  } catch (e) {
    console.warn(`[scout:adj] team_adv_season unavailable, skipping:`, e);
    return 0;
  }
  if (defRows.length < 2) {
    console.log(`[scout:adj] only ${defRows.length} rated defences, skipping`);
    return 0;
  }

  const defPpa = new Map<string, number | null>();
  for (const r of defRows) defPpa.set(String(r.team).trim(), Number(r.def_ppa));
  const defPct = defenseStrengthPct(defPpa);

  const { results: weekRows } = await db
    .prepare(
      `SELECT player_id, team, opponent, fpts
         FROM scout_week_stats
        WHERE season = ? AND fpts IS NOT NULL
        ORDER BY player_id`
    )
    .bind(season)
    .all<any>();

  const byPlayer = new Map<string, WeekFpts[]>();
  for (const r of weekRows || []) {
    const id = String(r.player_id);
    if (!byPlayer.has(id)) byPlayer.set(id, []);
    byPlayer.get(id)!.push({
      player_id: id,
      team: r.team ?? null,
      opponent: r.opponent ? String(r.opponent).trim() : null,
      fpts: r.fpts === null || r.fpts === undefined ? null : Number(r.fpts),
    });
  }

  const ts = Math.floor(Date.now() / 1000);
  const stmts: D1PreparedStatement[] = [];
  for (const [playerId, rows] of byPlayer) {
    const res = adjustedPpg(rows, defPct);
    if (res.games === 0) continue;
    stmts.push(
      db.prepare(
        `INSERT INTO scout_season_adj
           (season, player_id, team, games, ppg, adj_ppg, adj_delta, opp_def_pct_avg, games_rated, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(season, player_id) DO UPDATE SET
           team = excluded.team, games = excluded.games, ppg = excluded.ppg,
           adj_ppg = excluded.adj_ppg, adj_delta = excluded.adj_delta,
           opp_def_pct_avg = excluded.opp_def_pct_avg, games_rated = excluded.games_rated,
           updated_at = excluded.updated_at`
      ).bind(
        season, playerId, rows[0]?.team ?? null, res.games,
        res.ppg, res.adjPpg, res.adjDelta, res.oppDefPctAvg, res.gamesRated, ts
      )
    );
  }

  let written = 0;
  for (let i = 0; i < stmts.length; i += CHUNK) {
    const slice = stmts.slice(i, i + CHUNK);
    try {
      await db.batch(slice);
      written += slice.length;
    } catch (e) {
      console.error(`[scout:adj] batch failed at ${i}:`, e);
    }
  }
  console.log(`[scout:adj] season ${season}: ${written} players adjusted against ${defPct.size} rated defences`);
  return written;
}
