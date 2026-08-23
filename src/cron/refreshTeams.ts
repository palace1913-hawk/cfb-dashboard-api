import { refreshTeams } from "../routes/teams";
import { seasonOf, refreshCurrentUsage } from "../routes/fantasy";

// Weekly team metadata refresh. It also piggybacks the fantasy pool's
// current-season usage/PPA pull: that call fans out one request per ranked
// team, so it wants a slot that already runs off-peak and rarely — and if
// CFBD is unhappy it must not take the (cheap, always-useful) team upsert
// down with it.
export async function runRefreshTeams(env: Env) {
  const count = await refreshTeams(env);
  console.log(`[cron:teams] upserted ${count} teams`);

  try {
    const season = await seasonOf(env);
    await refreshCurrentUsage(env, season);
  } catch (e) {
    console.error("[cron:teams] usage refresh failed:", e);
  }
}
