import { computeModelRanking, computeAiRanking, explainDisagreements } from "../lib/cfp";
import { estimateCurrentWeek } from "../lib/week";
import { resolveCurrentWeek } from "../lib/calendar";

/**
 * Weekly CFP projection.
 *
 * Cadence: `40 14 * * TUE`. Tuesday is deliberate — it is when the real
 * selection committee releases its rankings — and 14:40 UTC puts this after
 * the daily 05:00 ratings/records refresh and after the Tuesday scout blocks,
 * so the model reads settled data rather than half of last week's.
 *
 * The two rankings are independent by design. The model runs first and always;
 * the AI runs second and is allowed to fail. An AI outage, a malformed JSON
 * reply or an unbound `env.AI` must never cost you the projection — the page
 * simply shows one column instead of two, and cfp_runs records why.
 */
export async function runRefreshCfp(env: Env): Promise<void> {
  const season = Number(env.CFBD_SEASON) || new Date().getUTCFullYear();

  // Rank the week that has just finished, not the one about to be played.
  const week = await latestScoredWeek(env, season);

  try {
    const r = await computeModelRanking(env, season, week);
    console.log(`[cron:cfp] model season=${season} week=${week}`, JSON.stringify(r));
  } catch (e) {
    // Nothing downstream can proceed without the model ranking, so this is the
    // one failure worth shouting about.
    console.error("[cron:cfp] model FAILED:", e);
    return;
  }

  let aiOk = false;
  try {
    const r = await computeAiRanking(env, season, week);
    aiOk = r.status === "ok" && r.ranked > 0;
    console.log(`[cron:cfp] ai season=${season} week=${week}`, JSON.stringify(r));
  } catch (e) {
    console.error("[cron:cfp] ai failed (model ranking is unaffected):", e);
  }

  // Third pass: the AI arguing its side of each gap. Only worth running when
  // there are two rankings to disagree about.
  if (!aiOk) return;
  try {
    const r = await explainDisagreements(env, season, week);
    console.log(`[cron:cfp] explain season=${season} week=${week}`, JSON.stringify(r));
  } catch (e) {
    console.error("[cron:cfp] explain failed (both rankings are unaffected):", e);
  }
}

/**
 * The most recent week with completed games. Falls back to the calendar
 * estimate only when the games table has nothing yet — which is preseason,
 * where week 0 is the honest answer.
 */
async function latestScoredWeek(env: Env, season: number): Promise<number> {
  const row = await env.DB
    .prepare(
      `SELECT MAX(week) w FROM games
        WHERE season = ? AND completed = 1 AND season_type = 'regular'`
    )
    .bind(season)
    .first<{ w: number | null }>();
  if (row && row.w != null) return Number(row.w);
  const played = await env.DB
    .prepare(`SELECT COUNT(*) c FROM games WHERE season = ? AND completed = 1`)
    .bind(season)
    .first<{ c: number }>();
  return (played?.c ?? 0) > 0 ? await resolveCurrentWeek(env.DB, season) : 0;
}
