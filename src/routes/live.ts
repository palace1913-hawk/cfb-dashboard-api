import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";

export const liveRoute = new Hono<{ Bindings: Env }>();

// Direct passthrough, not D1-cached — a live game's play-by-play changes too
// fast for a D1 round-trip to add value. Instead there's a lightweight,
// best-effort in-isolate throttle: repeated requests for the same gameId
// within 20s get the last response instead of hitting CFBD again. This is
// NOT a hard guarantee (each Worker isolate has its own memory, and Cloudflare
// may route requests to different isolates), just a cheap defense against a
// single browser tab polling too aggressively.
const throttleCache = new Map<string, { at: number; body: any }>();
const THROTTLE_MS = 20_000;

liveRoute.get("/:gameId", async (c) => {
  const env = c.env;
  const gameId = c.req.param("gameId");
  const cached = throttleCache.get(gameId);
  const now = Date.now();

  if (cached && now - cached.at < THROTTLE_MS) {
    return c.json(cached.body);
  }

  try {
    const rows = await cfbdFetch<any[]>(env, "/live/games", { gameId });
    const body = { gameId, live: rows?.[0] ?? null };
    throttleCache.set(gameId, { at: now, body });
    return c.json(body);
  } catch (e) {
    if (cached) return c.json(cached.body); // serve stale over erroring
    return c.json({ error: String(e) }, 502);
  }
});
