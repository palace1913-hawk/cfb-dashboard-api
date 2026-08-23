import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";
import { isFresh, touch, markError, TTL } from "../lib/cache";
import { upsertRankings } from "../lib/db";

export const rankingsRoute = new Hono<{ Bindings: Env }>();

async function refreshRankings(env: Env, year: string) {
  const pollWeeks = await cfbdFetch<any[]>(env, "/rankings", { year, seasonType: "regular" });
  await upsertRankings(env.DB, pollWeeks);
  await touch(env.DB, `rankings:${year}`, TTL.RANKINGS);
}

rankingsRoute.get("/", async (c) => {
  const env = c.env;
  const year = c.req.query("year") || env.CFBD_SEASON;
  const poll = c.req.query("poll") || "AP Top 25";
  const week = c.req.query("week");
  const key = `rankings:${year}`;

  if (!(await isFresh(env.DB, key))) {
    try {
      await refreshRankings(env, year);
    } catch (e) {
      await markError(env.DB, key, e);
    }
  }

  let targetWeek = week ? Number(week) : null;
  if (targetWeek == null) {
    // default to the latest week we have data for
    const row = await env.DB
      .prepare(`SELECT MAX(week) as w FROM poll_ranks WHERE season = ? AND poll = ?`)
      .bind(Number(year), poll)
      .first<{ w: number }>();
    targetWeek = row?.w ?? null;
  }

  const { results } = await env.DB
    .prepare(
      `SELECT * FROM poll_ranks WHERE season = ? AND poll = ? AND week = ? ORDER BY rank`
    )
    .bind(Number(year), poll, targetWeek)
    .all();

  return c.json({ year: Number(year), poll, week: targetWeek, ranks: results });
});

export { refreshRankings };
