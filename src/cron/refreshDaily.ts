import { refreshRankings } from "../routes/rankings";
import { refreshRecords } from "../routes/records";
import { refreshStats } from "../routes/stats";
import { refreshPPA } from "../routes/ppa";
import { refreshRatings, SYSTEMS } from "../routes/ratings";
import { runRefreshMedia } from "./refreshMedia";
import { refreshAdvancedSeason, refreshAdvancedGames } from "../lib/advanced";
import { rollupScoutAdjusted } from "../lib/scoutAdjusted";
import { refreshCalendar } from "../lib/calendar";
import { refreshWeather, refreshAts, refreshPregameWp } from "../lib/gameContext";

// The once-a-day catch-all. Each job is named and run in isolation so one
// dead CFBD endpoint leaves the rest of the dashboard refreshed instead of
// aborting the whole cron.
export async function runRefreshDaily(env: Env) {
  const year = env.CFBD_SEASON;
  const jobs: Array<[string, () => Promise<any>]> = [
    ["rankings", () => refreshRankings(env, year)],
    ["records", () => refreshRecords(env, year)],
    ["stats", () => refreshStats(env, year)],
    ["ppa", () => refreshPPA(env, year)],
    ...SYSTEMS.map(s => [`ratings:${s}`, () => refreshRatings(env, s, year)] as [string, () => Promise<any>]),
    // Real week boundaries. Runs FIRST: everything downstream that asks "what
    // week is it" reads the table this writes, and a stale answer there is
    // worse than a stale rating.
    ["calendar", () => refreshCalendar(env, year)],

    // Game context — weather, against-the-spread records, pregame win
    // probability. One call each, and each one feeds something already built:
    // the Pick'em slate, the CFP digest, the betting page.
    ["weather", () => refreshWeather(env, year)],
    ["ats", () => refreshAts(env, year)],
    ["wp:pregame", () => refreshPregameWp(env, year)],

    // Opponent-adjusted efficiency. Two calls a day, and they are what stop
    // the CFP model and the scouting rollup from treating a win over a bad
    // team the same as a win over a good one.
    ["advanced:season", () => refreshAdvancedSeason(env, year)],
    ["advanced:games", () => refreshAdvancedGames(env, year)],
    // Local-only, and deliberately AFTER advanced:season — it reads the table
    // that job just wrote.
    ["scout:adjusted", () => rollupScoutAdjusted(env, Number(year))],
    ["media", () => runRefreshMedia(env)],
  ];
  for (const [name, job] of jobs) {
    try {
      await job();
      console.log(`[cron:daily] refreshed ${name}`);
    } catch (e) {
      console.error(`[cron:daily] failed ${name}:`, e);
    }
  }
}
