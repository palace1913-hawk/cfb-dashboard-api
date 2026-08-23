import { refreshRankings } from "../routes/rankings";
import { refreshRecords } from "../routes/records";
import { refreshStats } from "../routes/stats";
import { refreshPPA } from "../routes/ppa";
import { refreshRatings, SYSTEMS } from "../routes/ratings";
import { runRefreshMedia } from "./refreshMedia";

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
