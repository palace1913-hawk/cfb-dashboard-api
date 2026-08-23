import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";
import { isFresh, touch, markError, TTL } from "../lib/cache";
import { upsertGames } from "../lib/db";

export const scheduleRoute = new Hono<{ Bindings: Env }>();

scheduleRoute.get("/:team", async (c) => {
  const env = c.env;
  const team = c.req.param("team");
  const year = c.req.query("year") || env.CFBD_SEASON;
  const key = `schedule:${team}:${year}`;

  if (!(await isFresh(env.DB, key))) {
    try {
      const games = await cfbdFetch<any[]>(env, "/games", { year, team });
      await upsertGames(env.DB, games);
      await touch(env.DB, key, TTL.SCHEDULE);
    } catch (e) {
      await markError(env.DB, key, e);
    }
  }

  // LEFT JOIN pulls in the broadcast network when the media refresh has one;
  // games without an announced window just come back with tv = null.
  const { results } = await env.DB.prepare(
    `SELECT g.*, m.tv AS tv
       FROM games g
       LEFT JOIN game_media m ON m.game_id = g.id
      WHERE g.season = ? AND (g.home_team = ? OR g.away_team = ?)
      ORDER BY g.start_date`
  )
    .bind(Number(year), team, team)
    .all();

  return c.json({ team, year: Number(year), games: results });
});
