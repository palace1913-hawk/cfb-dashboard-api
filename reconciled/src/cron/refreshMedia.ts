import { cfbdFetch } from "../lib/cfbd";

// TV listings for the season, stored alongside the games rather than in them:
// /games/media is a separate CFBD endpoint, and folding it into the games
// upsert would mean a failed media call could block a scores refresh.
export async function runRefreshMedia(env: Env) {
  const year = env.CFBD_SEASON;
  const ts = Math.floor(Date.now() / 1000);
  try {
    const rows = await cfbdFetch<any[]>(env, "/games/media", { year, seasonType: "regular" });
    const stmts = (rows || []).filter(m => m && m.id != null).map(m => {
      // Some games come back with a single `outlet`, others with an `outlets`
      // array; the dashboard only ever shows one channel, so take the first.
      const tv = m.outlet || (Array.isArray(m.outlets) ? m.outlets[0] : null) || null;
      return env.DB.prepare(`INSERT OR REPLACE INTO game_media (game_id, tv, updated_at) VALUES (?,?,?)`)
        .bind(m.id, tv, ts);
    });
    if (stmts.length) await env.DB.batch(stmts);
    console.log(`[cron:media] stored TV for ${stmts.length} games`);
  } catch (e) {
    console.error(`[cron:media] failed:`, e);
  }
}
