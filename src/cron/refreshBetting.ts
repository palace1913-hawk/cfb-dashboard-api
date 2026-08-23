import { refreshBetting } from "../routes/betting";
import { scorePickem } from "../routes/pickem";
import { scoreFantasy } from "../routes/fantasy";
import { cfbdFetch } from "../lib/cfbd";
import { upsertGames } from "../lib/db";
import { estimateCurrentWeek } from "../lib/week";
import { snapshotBettingLines } from "../lib/lineHistory";
import { resolveCurrentWeek } from "../lib/calendar";

export async function runRefreshBetting(env: Env) {
  const year = env.CFBD_SEASON;
  // Whole-season pull, unscoped by week — betting_games/lines is a small
  // enough dataset for one season that this is simpler and cheap (1 call
  // every 3h, see budget math) rather than tracking "current week" separately.
  await refreshBetting(env, year);
  console.log(`[cron:betting] refreshed season ${year}`);

  // Current-week results for ALL teams (one extra CFBD call, 8/day): pick'em
  // slates include non-favorite Top 25 games whose finals would otherwise
  // only reach the `games` table if someone happened to load that team's
  // schedule. This keeps every slate game scoreable within ~3h of final.
  try {
    const week = await resolveCurrentWeek(env.DB, Number(year));
    const games = await cfbdFetch<any[]>(env, "/games", { year, week });
    await upsertGames(env.DB, games);
    console.log(`[cron:betting] refreshed week ${week} results (${games.length} games)`);
  } catch (e) {
    console.error(`[cron:betting] week results refresh failed:`, e);
  }

  // Line movement, for free. refreshBetting() OVERWRITES betting_lines every
  // run, so eight times a day the previous numbers are simply thrown away.
  // Snapshotting the freshly-written values costs one row per game per provider
  // and turns three months of discarded data into the movement history that
  // paid providers sell as a premium feature. Runs AFTER the refresh so each
  // snapshot is current rather than a run behind. Wrapped: a snapshot failing
  // must never cost us the scoring runs below.
  try {
    const n = await snapshotBettingLines(env, Number(year));
    console.log(`[cron:betting] line snapshot: ${n} rows`);
  } catch (e) {
    console.error(`[cron:betting] line snapshot failed:`, e);
  }

  // Piggyback pick'em scoring on this 3-hourly cron: pure D1 work, no CFBD
  // calls, so completed games get scored within a few hours of going final.
  try {
    await scorePickem(env);
  } catch (e) {
    console.error(`[cron:betting] pickem scoring failed:`, e);
  }

  // Fantasy scoring rides the same cron. One extra CFBD call (/games/players
  // for the current week) covers every rostered player's box score, so this
  // costs 8 calls/day regardless of league size.
  try {
    await scoreFantasy(env);
  } catch (e) {
    console.error(`[cron:betting] fantasy scoring failed:`, e);
  }
}
