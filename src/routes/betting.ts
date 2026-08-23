import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";
import { isFresh, touch, markError, TTL } from "../lib/cache";
import { upsertBetting } from "../lib/db";

export const bettingRoute = new Hono<{ Bindings: Env }>();

async function refreshBetting(env: Env, year: string, week?: string) {
  const rows = await cfbdFetch<any[]>(env, "/games/betting", { year, week });
  await upsertBetting(env.DB, rows);
  await touch(env.DB, `betting:${year}:${week || "all"}`, TTL.BETTING);
}

bettingRoute.get("/", async (c) => {
  const env = c.env;
  const year = c.req.query("year") || env.CFBD_SEASON;
  const week = c.req.query("week");
  const team = c.req.query("team");
  const key = `betting:${year}:${week || "all"}`;

  if (!(await isFresh(env.DB, key))) {
    try {
      await refreshBetting(env, year, week);
    } catch (e) {
      await markError(env.DB, key, e);
    }
  }

  let sql = `SELECT * FROM betting_games WHERE season = ?`;
  const binds: any[] = [Number(year)];
  if (week) {
    sql += ` AND week = ?`;
    binds.push(Number(week));
  }
  if (team) {
    sql += ` AND (home_team = ? OR away_team = ?)`;
    binds.push(team, team);
  }
  sql += ` ORDER BY week`;

  const { results: games } = await env.DB.prepare(sql).bind(...binds).all<any>();

  const gameIds = (games || []).map((g) => g.id);
  let lines: any[] = [];
  if (gameIds.length) {
    const placeholders = gameIds.map(() => "?").join(",");
    const { results } = await env.DB
      .prepare(`SELECT * FROM betting_lines WHERE game_id IN (${placeholders})`)
      .bind(...gameIds)
      .all<any>();
    lines = results || [];
  }
  const linesByGame = new Map<number, any[]>();
  for (const l of lines) {
    if (!linesByGame.has(l.game_id)) linesByGame.set(l.game_id, []);
    linesByGame.get(l.game_id)!.push(l);
  }

  return c.json({
    year: Number(year),
    games: (games || []).map((g) => ({ ...g, lines: linesByGame.get(g.id) || [] })),
  });
});

export { refreshBetting };
