import { Hono } from "hono";

// Deliberately D1-only — never calls CFBD on a user request. The 1-minute
// cron (see cron/refreshScoreboard.ts) is the sole writer to scoreboard_live,
// which keeps a burst of page loads/open tabs from fanning out into extra
// CFBD calls. See README.md for the reasoning.
export const scoreboardRoute = new Hono<{ Bindings: Env }>();

scoreboardRoute.get("/", async (c) => {
  const env = c.env;
  const season = c.req.query("season") || env.CFBD_SEASON;
  const week = c.req.query("week");

  let sql = `SELECT * FROM scoreboard_live WHERE season = ?`;
  const binds: any[] = [Number(season)];
  if (week) {
    sql += ` AND week = ?`;
    binds.push(Number(week));
  }
  sql += ` ORDER BY start_date`;

  const { results } = await env.DB.prepare(sql).bind(...binds).all<any>();

  return c.json({
    season: Number(season),
    games: (results || []).map((g) => ({
      ...g,
      venue: JSON.parse(g.venue_json || "{}"),
      weather: JSON.parse(g.weather_json || "{}"),
      betting: JSON.parse(g.betting_json || "{}"),
    })),
  });
});
