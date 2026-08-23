import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";
import { isFresh, touch, markError, TTL } from "../lib/cache";
import { upsertTeams } from "../lib/db";

export const teamsRoute = new Hono<{ Bindings: Env }>();

async function refreshTeams(env: Env) {
  // FBS + FCS (covers Harvard/Ivy League favorites) — deliberately skips
  // D-II/D-III, which aren't relevant to this dashboard and would be a much
  // bigger payload for no benefit.
  const [fbs, fcs] = await Promise.all([
    cfbdFetch<any[]>(env, "/teams", { classification: "fbs" }),
    cfbdFetch<any[]>(env, "/teams", { classification: "fcs" }),
  ]);
  const count = await upsertTeams(env.DB, [...fbs, ...fcs].filter((t) => t && (t.classification === "fbs" || t.classification === "fcs")));
  await touch(env.DB, "teams:all", TTL.TEAMS);
  return count;
}

teamsRoute.get("/", async (c) => {
  const env = c.env;
  const fresh = await isFresh(env.DB, "teams:all");
  if (!fresh) {
    try {
      await refreshTeams(env);
    } catch (e) {
      await markError(env.DB, "teams:all", e);
      // fall through and serve whatever's in D1, even if stale/empty
    }
  }
  const { results } = await env.DB.prepare("SELECT * FROM teams ORDER BY school").all();
  return c.json({ teams: results });
});

teamsRoute.get("/:id", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(id).first();
  if (!row) return c.json({ error: "not found" }, 404);
  return c.json(row);
});

export { refreshTeams };
