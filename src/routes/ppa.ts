import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";
import { isFresh, touch, markError, TTL } from "../lib/cache";
import { upsertPPA } from "../lib/db";

export const ppaRoute = new Hono<{ Bindings: Env }>();

async function refreshPPA(env: Env, year: string) {
  const rows = await cfbdFetch<any[]>(env, "/ppa/teams", { year });
  await upsertPPA(env.DB, rows);
  await touch(env.DB, `ppa:${year}`, TTL.PPA);
}

ppaRoute.get("/:team", async (c) => {
  const env = c.env;
  const team = c.req.param("team");
  const year = c.req.query("year") || env.CFBD_SEASON;
  const key = `ppa:${year}`;

  if (!(await isFresh(env.DB, key))) {
    try {
      await refreshPPA(env, year);
    } catch (e) {
      await markError(env.DB, key, e);
    }
  }

  const row = await env.DB
    .prepare(`SELECT * FROM team_ppa WHERE season = ? AND team = ?`)
    .bind(Number(year), team)
    .first<any>();

  if (!row) return c.json({ error: "not found" }, 404);
  return c.json({
    ...row,
    offense: JSON.parse(row.offense_json || "{}"),
    defense: JSON.parse(row.defense_json || "{}"),
  });
});

export { refreshPPA };
