// Real week boundaries.
//
// src/lib/week.ts guesses the current week from the date: season starts Aug 23,
// divide by seven, clamp. Its own comment concedes CFBD's boundaries shift year
// to year, and it is wrong by a week whenever the season opens on a different
// Saturday. That guess picks which week the fantasy scorer scores and which
// week the live page shows, so being wrong is not cosmetic.
//
// /calendar returns the actual first and last kickoff of every week. One call
// per season. The estimate stays as a fallback for a season not yet ingested —
// a missing table must degrade to the old behaviour, not to an error.

import { cfbdFetch } from "./cfbd";
import { touch, markError } from "./cache";
import { estimateCurrentWeek } from "./week";

export const SEASON_TYPE = "regular";
const nowSec = () => Math.floor(Date.now() / 1000);

export interface CalendarWeek {
  week: number;
  seasonType: string;
  firstGame: string | null;
  lastGame: string | null;
}

function str(v: any): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}
function num(v: any): number | null {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/** Tolerant of the field spellings CFBD has used for these. */
export function mapCalendarWeek(row: any): CalendarWeek | null {
  const week = num(row?.week);
  if (week === null) return null;
  return {
    week,
    seasonType: str(row?.seasonType) ?? str(row?.season_type) ?? SEASON_TYPE,
    firstGame: str(row?.firstGameStart) ?? str(row?.first_game_start) ?? str(row?.startDate) ?? null,
    lastGame: str(row?.lastGameStart) ?? str(row?.last_game_start) ?? str(row?.endDate) ?? null,
  };
}

export async function refreshCalendar(env: Env, season: number | string): Promise<number> {
  const year = String(season);
  const key = `calendar:${year}`;
  try {
    const raw = await cfbdFetch<any[]>(env, "/calendar", { year });
    const rows = (Array.isArray(raw) ? raw : []).map(mapCalendarWeek).filter((r): r is CalendarWeek => !!r);
    const ts = nowSec();
    const stmts = rows.map((r, i) =>
      env.DB.prepare(
        `INSERT INTO season_calendar (season, season_type, week, first_game, last_game, detail_json, updated_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(season, season_type, week) DO UPDATE SET
           first_game = excluded.first_game, last_game = excluded.last_game,
           detail_json = excluded.detail_json, updated_at = excluded.updated_at`
      ).bind(Number(year), r.seasonType, r.week, r.firstGame, r.lastGame,
             JSON.stringify((Array.isArray(raw) ? raw : [])[i] ?? {}), ts)
    );
    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
    await touch(env.DB, key, 20 * 3600);
    console.log(`[calendar] season ${year}: ${rows.length} weeks`);
    return rows.length;
  } catch (e) {
    await markError(env.DB, key, e);
    throw e;
  }
}

/**
 * Pick the week a moment falls in, from ingested boundaries.
 *
 * Between weeks — Monday through Thursday, when nothing has kicked off — the
 * answer is the week that just finished, NOT the one coming up. A fantasy
 * scorer that jumped to next week on Sunday night would stop updating the
 * results people are still looking at.
 *
 * Returns null when the calendar cannot answer, so the caller falls back.
 */
export function weekForDate(weeks: CalendarWeek[], atMs: number): number | null {
  const usable = weeks
    .filter(w => w.firstGame)
    .map(w => ({
      week: w.week,
      start: Date.parse(w.firstGame as string),
      end: w.lastGame ? Date.parse(w.lastGame as string) : NaN,
    }))
    .filter(w => Number.isFinite(w.start))
    .sort((a, b) => a.start - b.start);
  if (!usable.length) return null;

  // Before the season opens, week 1.
  if (atMs < usable[0].start) return usable[0].week;

  let answer = usable[0].week;
  for (const w of usable) {
    if (atMs >= w.start) answer = w.week;
    else break;
  }
  return answer;
}

/**
 * The current week, from the calendar table when it has been ingested and from
 * the date estimate when it has not.
 */
export async function resolveCurrentWeek(db: D1Database, season: number, at: Date = new Date()): Promise<number> {
  try {
    const { results } = await db
      .prepare(
        `SELECT week, season_type, first_game, last_game
           FROM season_calendar WHERE season = ? AND season_type = ? ORDER BY week`
      )
      .bind(season, SEASON_TYPE)
      .all<any>();
    const weeks: CalendarWeek[] = (results || []).map(r => ({
      week: Number(r.week),
      seasonType: String(r.season_type),
      firstGame: r.first_game ?? null,
      lastGame: r.last_game ?? null,
    }));
    const w = weekForDate(weeks, at.getTime());
    if (w !== null) return w;
  } catch (e) {
    console.warn("[calendar] falling back to the date estimate:", e);
  }
  return estimateCurrentWeek(season, at);
}
