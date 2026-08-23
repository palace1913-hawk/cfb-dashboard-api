import { Hono } from "hono";
import { estimateCurrentWeek } from "../lib/week";

// Family pick'em: pick Win or Lose on every game involving a Top 25 team.
// Correct picks earn 1-10 points scaled by how unlikely the call was
// according to the betting odds frozen when the week's slate was built.
// All picks lock at the week's first kickoff. Scoring is automatic —
// scorePickem() runs from the cron whenever results land in `games`.

export const pickemRoute = new Hono<{ Bindings: Env }>();

async function getConfig(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare(`SELECT value FROM pickem_config WHERE key = ?`).bind(key).first<{ value: string }>();
  return row ? row.value : null;
}

// Implied win probability for the HOME team, best-effort from what the
// betting snapshot has: moneylines when present, else the spread (~2.6% win
// probability per point, the standard rough conversion), else a coin flip.
function homeWinProb(spread: number | null, homeMl: number | null, awayMl: number | null): number {
  if (homeMl != null && awayMl != null) {
    const p = homeMl < 0 ? -homeMl / (-homeMl + 100) : 100 / (homeMl + 100);
    return Math.min(0.97, Math.max(0.03, p));
  }
  if (spread != null) {
    // CFBD spread is the home team's line; negative = home favored.
    return Math.min(0.95, Math.max(0.05, 0.5 - 0.026 * spread));
  }
  return 0.5;
}

function ptsFromProb(p: number): number {
  // Payout for correctly picking an outcome with win probability p:
  // 10 * (1 - p), rounded, floor 1. Coin flip pays 5; big upset pays 9-10.
  return Math.max(1, Math.round(10 * (1 - p)));
}

// Builds (or returns) the frozen slate for a season/week: every game that
// week involving a team in the latest AP Top 25, with the betting line
// snapshotted at build time. Games added later (e.g. lines that appear
// after the slate exists) only get their odds backfilled if they had none.
async function ensureSlate(env: Env, season: number, week: number) {
  const db = env.DB;
  const existing = await db
    .prepare(`SELECT COUNT(*) as c FROM pickem_slates WHERE season = ? AND week = ?`)
    .bind(season, week)
    .first<{ c: number }>();
  if ((existing?.c ?? 0) > 0) return;

  // Latest AP poll week we have.
  const { results: ranks } = await db
    .prepare(
      `SELECT school, rank FROM poll_ranks
        WHERE season = ? AND poll = 'AP Top 25'
          AND week = (SELECT MAX(week) FROM poll_ranks WHERE season = ? AND poll = 'AP Top 25')`
    )
    .bind(season, season)
    .all<{ school: string; rank: number }>();
  if (!ranks || !ranks.length) return; // no poll yet — no slate

  const rankMap = new Map(ranks.map(r => [r.school, r.rank]));
  const names = ranks.map(r => r.school);
  const ph = names.map(() => "?").join(",");

  const { results: games } = await db
    .prepare(
      `SELECT id, home_team, away_team, start_date FROM games
        WHERE season = ? AND week = ? AND completed = 0
          AND (home_team IN (${ph}) OR away_team IN (${ph}))`
    )
    .bind(season, week, ...names, ...names)
    .all<any>();
  if (!games || !games.length) return;

  const ts = Math.floor(Date.now() / 1000);
  const stmts = [];
  for (const g of games) {
    const line = await db
      .prepare(`SELECT spread, formatted_spread, home_moneyline, away_moneyline FROM betting_lines WHERE game_id = ? LIMIT 1`)
      .bind(g.id)
      .first<any>();
    const pHome = homeWinProb(line?.spread ?? null, line?.home_moneyline ?? null, line?.away_moneyline ?? null);
    stmts.push(
      db.prepare(
        `INSERT OR IGNORE INTO pickem_slates
           (season, week, game_id, home_team, away_team, home_rank, away_rank, start_date,
            spread, formatted_spread, home_ml, away_ml, home_win_pts, away_win_pts, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(
        season, week, g.id, g.home_team, g.away_team,
        rankMap.get(g.home_team) ?? null, rankMap.get(g.away_team) ?? null,
        g.start_date,
        line?.spread ?? null, line?.formatted_spread ?? null,
        line?.home_moneyline ?? null, line?.away_moneyline ?? null,
        ptsFromProb(pHome), ptsFromProb(1 - pHome), ts
      )
    );
  }
  if (stmts.length) await db.batch(stmts);
}

async function weekLockTime(db: D1Database, season: number, week: number): Promise<string | null> {
  const row = await db
    .prepare(`SELECT MIN(start_date) as t FROM pickem_slates WHERE season = ? AND week = ?`)
    .bind(season, week)
    .first<{ t: string }>();
  return row?.t ?? null;
}

// ---- API ----

pickemRoute.post("/join", async (c) => {
  const body = await c.req.json<{ code: string; name: string }>().catch(() => null);
  if (!body?.code || !body?.name) return c.json({ error: "code and name required" }, 400);
  const invite = await getConfig(c.env.DB, "invite_code");
  if (!invite || body.code.trim().toUpperCase() !== invite.toUpperCase()) {
    return c.json({ error: "That invite code isn't right." }, 403);
  }
  const name = body.name.trim().slice(0, 30);
  if (!name) return c.json({ error: "name required" }, 400);
  const now = Math.floor(Date.now() / 1000);
  await c.env.DB.prepare(`INSERT OR IGNORE INTO pickem_players (name, created_at) VALUES (?, ?)`).bind(name, now).run();
  const player = await c.env.DB.prepare(`SELECT id, name FROM pickem_players WHERE name = ?`).bind(name).first();
  return c.json({ player });
});

pickemRoute.get("/slate", async (c) => {
  const env = c.env;
  const season = Number((await getConfig(env.DB, "season")) || env.CFBD_SEASON);
  const week = c.req.query("week") ? Number(c.req.query("week")) : estimateCurrentWeek(season);
  await ensureSlate(env, season, week);

  const { results: slate } = await env.DB
    .prepare(`SELECT * FROM pickem_slates WHERE season = ? AND week = ? ORDER BY start_date`)
    .bind(season, week)
    .all();

  const lockAt = await weekLockTime(env.DB, season, week);
  const locked = lockAt ? Date.now() >= new Date(lockAt).getTime() : false;

  let myPicks: any[] = [];
  const playerId = c.req.query("player_id");
  if (playerId) {
    const { results } = await env.DB
      .prepare(`SELECT game_id, pick_team, correct, points_awarded FROM pickem_picks WHERE season = ? AND week = ? AND player_id = ?`)
      .bind(season, week, Number(playerId))
      .all();
    myPicks = results || [];
  }

  return c.json({ season, week, lockAt, locked, games: slate, myPicks });
});

pickemRoute.post("/picks", async (c) => {
  const env = c.env;
  const body = await c.req
    .json<{ code: string; player_id: number; week?: number; picks: Array<{ game_id: number; pick_team: string }> }>()
    .catch(() => null);
  if (!body?.code || !body?.player_id || !Array.isArray(body.picks)) return c.json({ error: "bad request" }, 400);

  const invite = await getConfig(env.DB, "invite_code");
  if (!invite || body.code.trim().toUpperCase() !== invite.toUpperCase()) return c.json({ error: "bad invite code" }, 403);

  const season = Number((await getConfig(env.DB, "season")) || env.CFBD_SEASON);
  const week = body.week ?? estimateCurrentWeek(season);

  const lockAt = await weekLockTime(env.DB, season, week);
  if (lockAt && Date.now() >= new Date(lockAt).getTime()) {
    return c.json({ error: "Picks are locked — the first game of the week has kicked off." }, 409);
  }

  const now = Math.floor(Date.now() / 1000);
  const stmts = [];
  for (const p of body.picks.slice(0, 60)) {
    // Only accept picks for games actually on the slate, for a team in that game.
    const g = await env.DB
      .prepare(`SELECT home_team, away_team FROM pickem_slates WHERE season = ? AND week = ? AND game_id = ?`)
      .bind(season, week, p.game_id)
      .first<{ home_team: string; away_team: string }>();
    if (!g || (p.pick_team !== g.home_team && p.pick_team !== g.away_team)) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO pickem_picks (season, week, game_id, player_id, pick_team, points_awarded, correct, picked_at)
         VALUES (?,?,?,?,?,NULL,NULL,?)`
      ).bind(season, week, p.game_id, body.player_id, p.pick_team, now)
    );
  }
  if (stmts.length) await env.DB.batch(stmts);
  return c.json({ ok: true, saved: stmts.length });
});

pickemRoute.get("/leaderboard", async (c) => {
  const env = c.env;
  const season = Number((await getConfig(env.DB, "season")) || env.CFBD_SEASON);

  const { results: totals } = await env.DB
    .prepare(
      `SELECT pl.name, pk.player_id,
              SUM(COALESCE(pk.points_awarded, 0)) as points,
              SUM(CASE WHEN pk.correct = 1 THEN 1 ELSE 0 END) as wins,
              SUM(CASE WHEN pk.correct = 0 THEN 1 ELSE 0 END) as losses
         FROM pickem_picks pk JOIN pickem_players pl ON pl.id = pk.player_id
        WHERE pk.season = ?
        GROUP BY pk.player_id
        ORDER BY points DESC, wins DESC`
    )
    .bind(season)
    .all();

  const { results: weekly } = await env.DB
    .prepare(
      `SELECT pk.week, pl.name, SUM(COALESCE(pk.points_awarded, 0)) as points
         FROM pickem_picks pk JOIN pickem_players pl ON pl.id = pk.player_id
        WHERE pk.season = ?
        GROUP BY pk.week, pk.player_id
        ORDER BY pk.week, points DESC`
    )
    .bind(season)
    .all();

  return c.json({ season, totals, weekly });
});

pickemRoute.get("/results", async (c) => {
  const env = c.env;
  const season = Number((await getConfig(env.DB, "season")) || env.CFBD_SEASON);
  const week = c.req.query("week") ? Number(c.req.query("week")) : estimateCurrentWeek(season);
  const lockAt = await weekLockTime(env.DB, season, week);
  const locked = lockAt ? Date.now() >= new Date(lockAt).getTime() : false;

  // Everyone's picks for the week — only exposed once picks are locked, so
  // nobody can copy someone else's board before kickoff.
  if (!locked) return c.json({ season, week, locked: false, picks: [] });

  const { results } = await env.DB
    .prepare(
      `SELECT pl.name, pk.game_id, pk.pick_team, pk.correct, pk.points_awarded,
              s.home_team, s.away_team, s.home_rank, s.away_rank
         FROM pickem_picks pk
         JOIN pickem_players pl ON pl.id = pk.player_id
         JOIN pickem_slates s ON s.season = pk.season AND s.week = pk.week AND s.game_id = pk.game_id
        WHERE pk.season = ? AND pk.week = ?
        ORDER BY pl.name, s.start_date`
    )
    .bind(season, week)
    .all();

  return c.json({ season, week, locked: true, picks: results });
});

// ---- Automatic scoring (called from cron) ----
// Marks each unscored pick correct/incorrect once its game has a final
// score in `games`, awarding the pre-frozen odds-based points.
export async function scorePickem(env: Env) {
  const db = env.DB;
  const { results } = await db
    .prepare(
      `SELECT pk.rowid as rid, pk.pick_team, s.home_team, s.away_team,
              s.home_win_pts, s.away_win_pts, g.home_points, g.away_points
         FROM pickem_picks pk
         JOIN pickem_slates s ON s.season = pk.season AND s.week = pk.week AND s.game_id = pk.game_id
         JOIN games g ON g.id = pk.game_id
        WHERE pk.correct IS NULL AND g.completed = 1
          AND g.home_points IS NOT NULL AND g.away_points IS NOT NULL`
    )
    .all<any>();
  if (!results || !results.length) return 0;

  const stmts = results.map((r) => {
    const winner = r.home_points > r.away_points ? r.home_team : r.away_team;
    const correct = r.pick_team === winner ? 1 : 0;
    const pts = correct ? (r.pick_team === r.home_team ? r.home_win_pts : r.away_win_pts) : 0;
    return db.prepare(`UPDATE pickem_picks SET correct = ?, points_awarded = ? WHERE rowid = ?`).bind(correct, pts, r.rid);
  });
  await db.batch(stmts);
  console.log(`[pickem] scored ${stmts.length} picks`);
  return stmts.length;
}
