import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";
import { isFresh, touch, markError, TTL } from "../lib/cache";
import { upsertStats } from "../lib/db";

export const statsRoute = new Hono<{ Bindings: Env }>();

async function refreshStats(env: Env, year: string) {
  const rows = await cfbdFetch<any[]>(env, "/stats/season", { year });
  await upsertStats(env.DB, rows);
  await touch(env.DB, `stats:${year}`, TTL.STATS);
}

statsRoute.get("/:team", async (c) => {
  const env = c.env;
  const team = c.req.param("team");
  const year = c.req.query("year") || env.CFBD_SEASON;
  const key = `stats:${year}`;

  if (!(await isFresh(env.DB, key))) {
    try {
      await refreshStats(env, year);
    } catch (e) {
      await markError(env.DB, key, e);
    }
  }

  const { results } = await env.DB
    .prepare(`SELECT stat_name, stat_value FROM team_stats WHERE season = ? AND team = ?`)
    .bind(Number(year), team)
    .all<{ stat_name: string; stat_value: number }>();

  const stats: Record<string, number> = {};
  for (const r of results || []) stats[r.stat_name] = r.stat_value;

  return c.json({ team, year: Number(year), stats });
});

export { refreshStats };
