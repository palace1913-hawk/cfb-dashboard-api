import { Hono } from "hono";
import { cfbdFetch, CfbdError } from "../lib/cfbd";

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
    // CFBD v2 path is /live/plays (the old /live/games 404s). The response is
    // an object for a single game on some builds and a one-element array on
    // others, so normalise rather than assuming either.
    const data = await cfbdFetch<any>(env, "/live/plays", { gameId });
    const live = Array.isArray(data) ? (data[0] ?? null) : (data ?? null);
    const body = { gameId, live };
    throttleCache.set(gameId, { at: now, body });
    return c.json(body);
  } catch (e) {
    // A game that has not kicked off yet answers 400 "No plays found for game."
    // That is a normal state, not a failure — pre-game views must not 502.
    if (e instanceof CfbdError && e.status === 400 && /no plays found/i.test(e.message)) {
      const body = { gameId, live: null, status: "not_started" as const };
      throttleCache.set(gameId, { at: now, body });
      return c.json(body);
    }
    if (cached) return c.json(cached.body); // serve stale over erroring
    return c.json({ error: String(e) }, 502);
  }
});
