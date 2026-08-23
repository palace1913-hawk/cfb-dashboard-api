import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";
import { isFresh, touch, markError, TTL } from "../lib/cache";
import { upsertRecords } from "../lib/db";

export const recordsRoute = new Hono<{ Bindings: Env }>();

async function refreshRecords(env: Env, year: string) {
  const rows = await cfbdFetch<any[]>(env, "/records", { year });
  await upsertRecords(env.DB, rows);
  await touch(env.DB, `records:${year}`, TTL.RECORDS);
}

// List mode — every team's record for a season, optionally scoped to one
// conference. Needed to compute a team's rank within its conference (the
// per-team route below can't do that on its own). Same cached rows, so this
// costs no extra CFBD calls beyond the shared daily refresh.
recordsRoute.get("/", async (c) => {
  const env = c.env;
  const year = c.req.query("year") || env.CFBD_SEASON;
  const conference = c.req.query("conference");
  const key = `records:${year}`;

  if (!(await isFresh(env.DB, key))) {
    try {
      await refreshRecords(env, year);
    } catch (e) {
      await markError(env.DB, key, e);
    }
  }

  let sql = `SELECT * FROM team_records WHERE season = ?`;
  const binds: any[] = [Number(year)];
  if (conference) {
    sql += ` AND conference = ?`;
    binds.push(conference);
  }
  sql += ` ORDER BY conf_wins DESC, conf_losses ASC, total_wins DESC`;

  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  return c.json({ year: Number(year), conference: conference || null, records: results });
});

recordsRoute.get("/:team", async (c) => {
  const env = c.env;
  const team = c.req.param("team");
  const year = c.req.query("year") || env.CFBD_SEASON;
  const key = `records:${year}`;

  if (!(await isFresh(env.DB, key))) {
    try {
      await refreshRecords(env, year);
    } catch (e) {
      await markError(env.DB, key, e);
    }
  }

  const row = await env.DB
    .prepare(`SELECT * FROM team_records WHERE season = ? AND team = ?`)
    .bind(Number(year), team)
    .first();

  if (!row) return c.json({ error: "not found" }, 404);
  return c.json(row);
});

export { refreshRecords };
