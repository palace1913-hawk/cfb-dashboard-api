import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";
import { isFresh, touch, markError, TTL } from "../lib/cache";
import { upsertRecruitingPlayers, upsertRecruitingTeams } from "../lib/db";

export const recruitingRoute = new Hono<{ Bindings: Env }>();

async function refreshRecruitingTeams(env: Env, year: string) {
  const rows = await cfbdFetch<any[]>(env, "/recruiting/teams", { year });
  await upsertRecruitingTeams(env.DB, rows);
  await touch(env.DB, `recruiting:teams:${year}`, TTL.RECRUITING);
}

async function refreshRecruitingPlayers(env: Env, year: string, team?: string, position?: string) {
  const rows = await cfbdFetch<any[]>(env, "/recruiting/players", { year, team, position });
  await upsertRecruitingPlayers(env.DB, rows);
  await touch(env.DB, `recruiting:players:${year}:${team || "all"}:${position || "all"}`, TTL.RECRUITING);
}

recruitingRoute.get("/teams", async (c) => {
  const env = c.env;
  const year = c.req.query("year") || env.CFBD_SEASON;
  const key = `recruiting:teams:${year}`;

  if (!(await isFresh(env.DB, key))) {
    try {
      await refreshRecruitingTeams(env, year);
    } catch (e) {
      await markError(env.DB, key, e);
    }
  }

  const { results } = await env.DB
    .prepare(`SELECT * FROM recruiting_teams WHERE year = ? ORDER BY rank`)
    .bind(Number(year))
    .all();

  return c.json({ year: Number(year), teams: results });
});

recruitingRoute.get("/players", async (c) => {
  const env = c.env;
  const year = c.req.query("year") || env.CFBD_SEASON;
  const team = c.req.query("team");
  const position = c.req.query("position");
  const key = `recruiting:players:${year}:${team || "all"}:${position || "all"}`;

  if (!(await isFresh(env.DB, key))) {
    try {
      await refreshRecruitingPlayers(env, year, team, position);
    } catch (e) {
      await markError(env.DB, key, e);
    }
  }

  let sql = `SELECT * FROM recruiting_players WHERE year = ?`;
  const binds: any[] = [Number(year)];
  if (team) {
    sql += ` AND committed_to = ?`;
    binds.push(team);
  }
  if (position) {
    sql += ` AND position = ?`;
    binds.push(position);
  }
  sql += ` ORDER BY ranking`;

  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  return c.json({ year: Number(year), players: results });
});

export { refreshRecruitingTeams, refreshRecruitingPlayers };
