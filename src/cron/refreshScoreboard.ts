import { cfbdFetch } from "../lib/cfbd";
import { replaceScoreboard } from "../lib/db";
import { estimateCurrentWeek } from "../lib/week";
import { isFresh, touch } from "../lib/cache";
import { scoreFantasy } from "../routes/fantasy";
import { resolveCurrentWeek } from "../lib/calendar";

// Runs every minute during the Wed-Sun game window (see wrangler.jsonc).
// Skips the actual CFBD call if there's no game within +/-4h of now, so the
// wide cron window doesn't burn calls on dead stretches even though it fires
// every minute regardless.
//
// Scope note: this only refreshes the /scoreboard feed (score, clock,
// possession, win probability — everything the scoreboard strip needs). It
// deliberately does NOT also proactively pull /live/plays play-by-play here
// — that's served on-demand by GET /api/live/:gameId (see routes/live.ts,
// which has its own 20s throttle) when a user actually opens a live game's
// detail view, rather than polled for every favorite team whether or not
// anyone's looking. Simpler, and still comfortably under budget either way.
const FANTASY_LIVE_KEY = "fantasy:live";
const FANTASY_LIVE_TTL = 300; // 5 minutes

export async function runRefreshScoreboard(env: Env) {
  const year = Number(env.CFBD_SEASON);
  const week = await resolveCurrentWeek(env.DB, year);
  const now = Date.now();
  const fourHoursMs = 4 * 3600 * 1000;

  const nearby = await env.DB
    .prepare(
      `SELECT COUNT(*) as c FROM games
       WHERE season = ? AND week BETWEEN ? AND ?
         AND start_date IS NOT NULL
         AND ABS(strftime('%s', start_date) - ?) < ?`
    )
    .bind(year, Math.max(1, week - 1), week + 1, Math.floor(now / 1000), fourHoursMs / 1000)
    .first<{ c: number }>();

  // If we don't have schedule data yet (e.g. very first run before the daily
  // cron has ever fired) nearby.c will be 0/undefined too — fetch anyway in
  // that case rather than skip forever.
  const haveScheduleData = await env.DB.prepare(`SELECT COUNT(*) as c FROM games WHERE season = ?`).bind(year).first<{ c: number }>();

  if ((nearby?.c ?? 0) === 0 && (haveScheduleData?.c ?? 0) > 0) {
    console.log(`[cron:scoreboard] no games within +/-4h of now, skipping CFBD call`);
    return;
  }

  try {
    const games = await cfbdFetch<any[]>(env, "/scoreboard");
    const count = await replaceScoreboard(env.DB, games);
    console.log(`[cron:scoreboard] upserted ${count} live/upcoming games for week ${week}`);
  } catch (e) {
    console.error(`[cron:scoreboard] failed:`, e);
  }

  // Live fantasy scoring rides along here rather than on a cron of its own.
  //
  // This handler already fires every minute of the game window and already
  // knows, from the check above, that there are games near enough to matter —
  // so the expensive part (deciding whether anything is happening) is done. A
  // separate cron would duplicate that logic and spend one of the account's
  // trigger slots to do it.
  //
  // FANTASY_LIVE_TTL throttles the actual call to once every five minutes:
  // /games/players returns the whole week in one request, so five-minute
  // scoring costs about 160 CFBD calls on a full Saturday. Scoring every
  // minute would cost five times that to move a number that barely changes
  // between plays.
  try {
    if (!(await isFresh(env.DB, FANTASY_LIVE_KEY))) {
      const n = await scoreFantasy(env);
      await touch(env.DB, FANTASY_LIVE_KEY, FANTASY_LIVE_TTL);
      console.log(`[cron:scoreboard] live fantasy scored ${n} players`);
    }
  } catch (e) {
    // Never let fantasy scoring take down the scoreboard refresh — the
    // scoreboard is what most of the app is looking at on a Saturday.
    console.error(`[cron:scoreboard] live fantasy scoring failed:`, e);
  }
}
