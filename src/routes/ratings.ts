import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";
import { isFresh, touch, markError, TTL } from "../lib/cache";
import { upsertRatings } from "../lib/db";

export const ratingsRoute = new Hono<{ Bindings: Env }>();

const SYSTEMS = ["sp", "elo", "fpi", "srs"] as const;
type System = (typeof SYSTEMS)[number];

async function refreshRatings(env: Env, system: System, year: string) {
  const rows = await cfbdFetch<any[]>(env, `/ratings/${system}`, { year });
  await upsertRatings(env.DB, system, rows);
  await touch(env.DB, `ratings:${system}:${year}`, TTL.RATINGS);
}

ratingsRoute.get("/:system", async (c) => {
  const env = c.env;
  const system = c.req.param("system") as System;
  if (!SYSTEMS.includes(system)) {
    return c.json({ error: `system must be one of ${SYSTEMS.join(", ")}` }, 400);
  }
  const year = c.req.query("year") || env.CFBD_SEASON;
  const key = `ratings:${system}:${year}`;

  if (!(await isFresh(env.DB, key))) {
    try {
      await refreshRatings(env, system, year);
    } catch (e) {
      await markError(env.DB, key, e);
    }
  }

  const { results } = await env.DB
    .prepare(`SELECT * FROM team_ratings WHERE season = ? AND system = ? ORDER BY rating DESC`)
    .bind(Number(year), system)
    .all<any>();

  return c.json({
    year: Number(year),
    system,
    teams: (results || []).map((r) => ({ ...r, detail: r.detail_json ? JSON.parse(r.detail_json) : null })),
  });
});

export { refreshRatings, SYSTEMS };
