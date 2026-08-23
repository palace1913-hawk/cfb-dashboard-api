import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";
import { isFresh, touch, markError, TTL } from "../lib/cache";
import { upsertMatchup, pairKey } from "../lib/db";

export const matchupRoute = new Hono<{ Bindings: Env }>();

matchupRoute.get("/", async (c) => {
  const env = c.env;
  const team1 = c.req.query("team1");
  const team2 = c.req.query("team2");
  if (!team1 || !team2) return c.json({ error: "team1 and team2 are required" }, 400);

  const key = `matchup:${pairKey(team1, team2)}`;

  if (!(await isFresh(env.DB, key))) {
    try {
      const matchup = await cfbdFetch<any>(env, "/teams/matchup", { team1, team2 });
      await upsertMatchup(env.DB, matchup);
      await touch(env.DB, key, TTL.MATCHUP);
    } catch (e) {
      await markError(env.DB, key, e);
    }
  }

  const row = await env.DB
    .prepare(`SELECT * FROM matchups WHERE pair_key = ?`)
    .bind(pairKey(team1, team2))
    .first<any>();

  if (!row) return c.json({ error: "no matchup history found" }, 404);
  return c.json({ ...row, games: JSON.parse(row.games_json || "[]") });
});
