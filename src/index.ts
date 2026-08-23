import { Hono } from "hono";

import { teamsRoute } from "./routes/teams";
import { scheduleRoute } from "./routes/schedule";
import { pickemRoute, scorePickem } from "./routes/pickem";
import { fantasyRoute } from "./routes/fantasy";
import { rankingsRoute } from "./routes/rankings";
import { ratingsRoute } from "./routes/ratings";
import { recordsRoute } from "./routes/records";
import { statsRoute } from "./routes/stats";
import { ppaRoute } from "./routes/ppa";
import { bettingRoute } from "./routes/betting";
import { matchupRoute } from "./routes/matchup";
import { recruitingRoute } from "./routes/recruiting";
import { scoreboardRoute } from "./routes/scoreboard";
import { liveRoute } from "./routes/live";
import { favoritesRoute } from "./routes/favorites";
import { scoutRoute } from "./routes/scout";
import { cfpRoute } from "./routes/cfp";
import { espnRoute } from "./routes/espn";
import { contextRoute } from "./routes/context";
import { buildHealth } from "./lib/health";

import { runRefreshTeams } from "./cron/refreshTeams";
import { runRefreshRecruiting } from "./cron/refreshRecruiting";
import { runRefreshDaily } from "./cron/refreshDaily";
import { runRefreshBetting } from "./cron/refreshBetting";
import { runRefreshScoreboard } from "./cron/refreshScoreboard";
import { runRefreshScoutRosters, runRefreshScoutSchedule, runRefreshScoutWeek } from "./cron/refreshScout";
import { runRefreshCfp } from "./cron/refreshCfp";
import { runRefreshEspnRosters, runRefreshEspnNews } from "./cron/refreshEspn";

const app = new Hono<{ Bindings: Env }>();

// The frontend is a double-click-to-open local HTML file, so browsers send
// `Origin: null` on its fetch() calls — not covered by Hono's default cors()
// origin matching, so this reflects whatever Origin was sent (including the
// literal string "null") back verbatim. No cookies/credentials are used
// anywhere in this API, so echoing the origin back has no meaningful
// security downside for a single-user personal tool like this.
app.use("*", async (c, next) => {
  const origin = c.req.header("Origin") || "*";
  c.header("Access-Control-Allow-Origin", origin);
  c.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  c.header("Access-Control-Allow-Headers", "Content-Type");
  if (c.req.method === "OPTIONS") return c.body(null, 204);
  await next();
});

// Serves the dashboard UI straight from D1, so the app is just a URL — no
// downloaded HTML files to keep in sync. The page content lives in the
// app_assets table and can be updated by writing to D1 directly, no
// redeploy needed for frontend changes.
app.get("/", async (c) => {
  const row = await c.env.DB
    .prepare(`SELECT content FROM app_assets WHERE name = 'dashboard'`)
    .first<{ content: string }>();
  if (row && row.content) return c.html(row.content);
  return c.json({ ok: true, service: "cfb-dashboard-api", note: "no dashboard asset loaded yet" });
});

app.get("/status", (c) => c.json({ ok: true, service: "cfb-dashboard-api" }));

// The pick'em game UI, served from D1 the same way as the dashboard.
app.get("/picks", async (c) => {
  const row = await c.env.DB
    .prepare(`SELECT content FROM app_assets WHERE name = 'pickem'`)
    .first<{ content: string }>();
  if (row && row.content) return c.html(row.content);
  return c.json({ ok: true, note: "pick'em UI not loaded yet" });
});

// The fantasy league UI, served from D1 like the other two pages.
app.get("/league", async (c) => {
  const row = await c.env.DB
    .prepare(`SELECT content FROM app_assets WHERE name = 'fantasy'`)
    .first<{ content: string }>();
  if (row && row.content) return c.html(row.content);
  return c.json({ ok: true, note: "fantasy UI not loaded yet" });
});

// The "how this works" explainer, served from D1 like the other pages.
app.get("/how", async (c) => {
  const row = await c.env.DB
    .prepare(`SELECT content FROM app_assets WHERE name = 'how'`)
    .first<{ content: string }>();
  if (row && row.content) return c.html(row.content);
  return c.json({ ok: true, note: "how-it-works page not loaded yet" });
});

// The CFP projection UI, served from D1 like the other pages.
app.get("/cfp", async (c) => {
  const row = await c.env.DB
    .prepare(`SELECT content FROM app_assets WHERE name = 'cfp'`)
    .first<{ content: string }>();
  if (row && row.content) return c.html(row.content);
  return c.json({ ok: true, note: "CFP UI not loaded yet" });
});

// The scouting report UI, served from D1 like the other three pages.
app.get("/scout", async (c) => {
  const row = await c.env.DB
    .prepare(`SELECT content FROM app_assets WHERE name = 'scout'`)
    .first<{ content: string }>();
  if (row && row.content) return c.html(row.content);
  return c.json({ ok: true, note: "scouting UI not loaded yet" });
});

app.route("/api/pickem", pickemRoute);
app.route("/api/fantasy", fantasyRoute);

app.route("/api/teams", teamsRoute);
app.route("/api/schedule", scheduleRoute);
app.route("/api/rankings", rankingsRoute);
app.route("/api/ratings", ratingsRoute);
app.route("/api/records", recordsRoute);
app.route("/api/stats", statsRoute);
app.route("/api/ppa", ppaRoute);
app.route("/api/betting", bettingRoute);
app.route("/api/matchup", matchupRoute);
app.route("/api/context", contextRoute);

// ---- GET /api/health -----------------------------------------------------
// One question, one answer: is anything broken right now?
//
// Always 200 by default so a browser tab can poll it without the console
// filling with red. `?strict=1` returns 503 when the status is "failing",
// which is the shape an uptime monitor wants.
app.get("/api/health", async (c) => {
  const report = await buildHealth(c.env);
  const strict = c.req.query("strict") === "1";
  const code = strict && report.status === "failing" ? 503 : 200;
  return c.json(report, code);
});
app.route("/api/recruiting", recruitingRoute);
app.route("/api/scoreboard", scoreboardRoute);
app.route("/api/live", liveRoute);
app.route("/api/favorites", favoritesRoute);
app.route("/api/scout", scoutRoute);
app.route("/api/cfp", cfpRoute);
app.route("/api/espn", espnRoute);

// Debug/ops route — quick visibility into cache freshness without needing to
// query D1 directly.
app.get("/api/cache-status", async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT * FROM cache_meta ORDER BY resource_key`).all();
  return c.json({ cache: results });
});

export default {
  fetch: app.fetch,

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    // These strings must match wrangler.jsonc's triggers.crons exactly —
    // Cloudflare passes the cron expression through as-written in event.cron.
    switch (event.cron) {
      case "0 8 * * TUE":
        ctx.waitUntil(runRefreshTeams(env));
        break;
      case "0 9 * * TUE":
        ctx.waitUntil(runRefreshRecruiting(env));
        break;
      case "0 5 * * *":
        ctx.waitUntil(runRefreshDaily(env));
        break;
      case "0 */3 * * *":
        ctx.waitUntil(runRefreshBetting(env));
        break;
      case "* 17-23,0-6 * * WED,THU,FRI,SAT,SUN":
        ctx.waitUntil(runRefreshScoreboard(env));
        break;
      case "0 2-12 * * TUE":
        ctx.waitUntil(runRefreshScoutRosters(env));
        break;
      case "20 13 * * TUE":
        ctx.waitUntil(runRefreshScoutSchedule(env));
        break;
      case "*/15 5-15 * * SUN,MON":
        ctx.waitUntil(runRefreshScoutWeek(env));
        break;
      case "40 14 * * TUE":
        ctx.waitUntil(runRefreshCfp(env));
        break;
      case "5 * * * WED,THU,FRI,SAT,SUN":
        ctx.waitUntil(runRefreshEspnRosters(env));
        break;
      case "35 */6 * * *":
        ctx.waitUntil(runRefreshEspnNews(env));
        break;
      default:
        console.warn(`[scheduled] unrecognized cron: ${event.cron}`);
    }
  },
};
