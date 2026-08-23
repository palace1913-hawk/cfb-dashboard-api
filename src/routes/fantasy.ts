import { Hono } from "hono";
import { cfbdFetch } from "../lib/cfbd";
import { estimateCurrentWeek } from "../lib/week";
import { enrichBatch, safe } from "./fantasyScout";
import { verifyAdminKey } from "../lib/adminAuth";
import { resolveCurrentWeek } from "../lib/calendar";

// College fantasy football league — open-pick format.
//
// There is no draft. The player pool is every skill player on a team in the
// current Coaches Poll Top 25, and everyone picks freely from it: two managers
// can roster the same player, so nobody waits on anyone else's turn.
//
// Squads are locked in three-week BLOCKS. Weeks 1-3 are block 1, weeks 4-6 are
// block 2, and so on. You can rebuild your squad however you like before a
// block's first kickoff; once it starts you're committed for those three
// weeks. Within a block you still set a weekly lineup from your 10 players.

export const fantasyRoute = new Hono<{ Bindings: Env }>();

const STARTER_SLOTS = ["QB", "RB1", "RB2", "WR1", "WR2", "TE", "FLEX"] as const;
const BENCH_SLOTS = 3;
const ROSTER_SIZE = STARTER_SLOTS.length + BENCH_SLOTS; // 10
const FLEX_ELIGIBLE = ["RB", "WR", "TE"];
const DRAFTABLE = ["QB", "RB", "WR", "TE", "FB"];
const BLOCK_WEEKS = 3;
const LAST_WEEK = 14;
// Minimum bodies needed to field a legal starting seven.
const MINIMUMS: Record<string, number> = { QB: 1, RB: 2, WR: 2, TE: 1 };

// ---- Scoring: standard fantasy ----
export function fantasyPoints(s: any): number {
  const p =
    (s.pass_yds || 0) / 25 + (s.pass_td || 0) * 4 - (s.pass_int || 0) * 2 +
    (s.rush_yds || 0) / 10 + (s.rush_td || 0) * 6 +
    (s.rec_yds || 0) / 10 + (s.rec_td || 0) * 6 -
    (s.fum_lost || 0) * 2;
  return Math.round(p * 100) / 100;
}

function num(v: any): number {
  const n = parseFloat(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

// /games/players is stat-type-major: one athlete appears once per
// (category, type). Pivot on athlete id, keyed by category because "YDS"
// exists under passing, rushing AND receiving.
export function pivotPlayerStats(games: any[]): any[] {
  const byPlayer = new Map<string, any>();
  for (const g of games || []) {
    for (const t of g.teams || []) {
      for (const cat of t.categories || []) {
        const c = String(cat.name || "").toLowerCase();
        for (const ty of cat.types || []) {
          const k = String(ty.name || "").toUpperCase();
          for (const a of ty.athletes || []) {
            const id = String(a.id ?? "");
            if (!id) continue;
            let row = byPlayer.get(id);
            if (!row) {
              row = {
                player_id: id, name: a.name || "", team: t.team || "",
                pass_yds: 0, pass_td: 0, pass_int: 0, rush_yds: 0, rush_td: 0,
                rec: 0, rec_yds: 0, rec_td: 0, fum_lost: 0,
              };
              byPlayer.set(id, row);
            }
            const n = num(a.stat);
            if (c === "passing") {
              if (k === "YDS") row.pass_yds = n;
              else if (k === "TD") row.pass_td = n;
              else if (k === "INT") row.pass_int = n;
            } else if (c === "rushing") {
              if (k === "YDS") row.rush_yds = n;
              else if (k === "TD") row.rush_td = n;
            } else if (c === "receiving") {
              if (k === "REC") row.rec = n;
              else if (k === "YDS") row.rec_yds = n;
              else if (k === "TD") row.rec_td = n;
            } else if (c === "fumbles") {
              if (k === "LOST") row.fum_lost = n;
            }
          }
        }
      }
    }
  }
  const out = [...byPlayer.values()];
  for (const r of out) r.points = fantasyPoints(r);
  return out;
}

// ---- Blocks ----
export function blockOf(week: number): number {
  return Math.max(1, Math.floor((Math.max(1, week) - 1) / BLOCK_WEEKS) + 1);
}
export function blockFirstWeek(block: number): number { return (block - 1) * BLOCK_WEEKS + 1; }
export function blockLastWeek(block: number): number { return Math.min(LAST_WEEK, block * BLOCK_WEEKS); }
export function lastBlock(): number { return blockOf(LAST_WEEK); }

// Circle-method round robin; a null entry is a bye.
export function roundRobin(ids: number[]): Array<Array<[number | null, number | null]>> {
  const arr: Array<number | null> = ids.slice();
  if (arr.length % 2 === 1) arr.push(null);
  const n = arr.length;
  const rounds: Array<Array<[number | null, number | null]>> = [];
  for (let r = 0; r < n - 1; r++) {
    const pairs: Array<[number | null, number | null]> = [];
    for (let i = 0; i < n / 2; i++) pairs.push([arr[i], arr[n - 1 - i]]);
    rounds.push(pairs);
    arr.splice(1, 0, arr.pop() as number | null);
  }
  return rounds;
}

// Fill starters from a squad, best-effort.
export function autoLineup(roster: Array<{ player_id: string; position: string }>): Record<string, string> {
  const pool = roster.slice();
  const out: Record<string, string> = {};
  const take = (positions: string[]) => {
    const i = pool.findIndex(p => positions.includes(p.position));
    return i === -1 ? null : pool.splice(i, 1)[0].player_id;
  };
  const assign = (slot: string, positions: string[]) => {
    const id = take(positions);
    if (id) out[slot] = id;
  };
  assign("QB", ["QB"]);
  assign("RB1", ["RB", "FB"]);
  assign("RB2", ["RB", "FB"]);
  assign("WR1", ["WR"]);
  assign("WR2", ["WR"]);
  assign("TE", ["TE"]);
  assign("FLEX", FLEX_ELIGIBLE.concat("FB"));
  return out;
}

// Is this set of players enough to field a legal starting seven?
export function squadLegality(positions: string[]) {
  const have: Record<string, number> = {};
  for (const p of positions) have[p] = (have[p] || 0) + 1;
  const rbs = (have.RB || 0) + (have.FB || 0);
  const missing: Record<string, number> = {};
  if ((have.QB || 0) < MINIMUMS.QB) missing.QB = MINIMUMS.QB - (have.QB || 0);
  if (rbs < MINIMUMS.RB) missing.RB = MINIMUMS.RB - rbs;
  if ((have.WR || 0) < MINIMUMS.WR) missing.WR = MINIMUMS.WR - (have.WR || 0);
  if ((have.TE || 0) < MINIMUMS.TE) missing.TE = MINIMUMS.TE - (have.TE || 0);
  return { legal: Object.keys(missing).length === 0 && positions.length > 0, missing, counts: have };
}

// ---- Config helpers ----
async function cfg(db: D1Database, key: string): Promise<string | null> {
  const r = await db.prepare(`SELECT value FROM ff_config WHERE key = ?`).bind(key).first<{ value: string }>();
  return r ? r.value : null;
}
async function checkCode(db: D1Database, code: string | undefined): Promise<boolean> {
  const invite = await cfg(db, "invite_code");
  return !!invite && !!code && code.trim().toUpperCase() === invite.toUpperCase();
}
export async function seasonOf(env: Env): Promise<number> {
  return Number((await cfg(env.DB, "season")) || env.CFBD_SEASON);
}

// Lineups and squads both key off the first kickoff of a week — one deadline
// to remember, shared with the pick'em.
async function weekLock(db: D1Database, season: number, week: number): Promise<string | null> {
  const r = await db.prepare(`SELECT MIN(start_date) t FROM games WHERE season = ? AND week = ?`)
    .bind(season, week).first<{ t: string }>();
  return r?.t ?? null;
}

// Which block can this manager edit right now, and until when. Once the
// current block has kicked off, edits roll forward to the next one.
async function editWindow(db: D1Database, season: number) {
  const week = await resolveCurrentWeek(db, season);
  const current = blockOf(week);
  const curLock = await weekLock(db, season, blockFirstWeek(current));
  const started = curLock ? Date.now() >= new Date(curLock).getTime() : false;
  const target = started ? Math.min(lastBlock(), current + 1) : current;
  const tLock = target === current ? curLock : await weekLock(db, season, blockFirstWeek(target));
  const open = !tLock || Date.now() < new Date(tLock).getTime();
  return {
    week, currentBlock: current, editBlock: target,
    editOpens: blockFirstWeek(target), editCloses: blockLastWeek(target),
    lockAt: tLock, open, currentLocked: started,
  };
}

// A manager who does nothing keeps the squad he had — the new block starts as
// a copy of the last one rather than empty.
async function ensureSquad(db: D1Database, season: number, block: number, managerId: number) {
  const have = await db
    .prepare(`SELECT COUNT(*) c FROM ff_squads WHERE season=? AND block=? AND manager_id=?`)
    .bind(season, block, managerId).first<{ c: number }>();
  if ((have?.c ?? 0) > 0 || block <= 1) return;
  const { results: prev } = await db
    .prepare(`SELECT player_id FROM ff_squads WHERE season=? AND block=? AND manager_id=?`)
    .bind(season, block - 1, managerId).all<{ player_id: string }>();
  if (!prev || !prev.length) return;
  const ts = Math.floor(Date.now() / 1000);
  await db.batch(prev.map(p => db.prepare(
    `INSERT OR IGNORE INTO ff_squads (season, block, manager_id, player_id, added_at) VALUES (?,?,?,?,?)`
  ).bind(season, block, managerId, p.player_id, ts)));
}

// ---- Player pool ----
export async function refreshFantasyPool(env: Env): Promise<number> {
  const season = await seasonOf(env);
  const { results: ranks } = await env.DB
    .prepare(
      `SELECT school, rank FROM poll_ranks
        WHERE season = ? AND poll = 'Coaches Poll'
          AND week = (SELECT MAX(week) FROM poll_ranks WHERE season = ? AND poll = 'Coaches Poll')
        ORDER BY rank`
    ).bind(season, season).all<{ school: string; rank: number }>();
  if (!ranks || !ranks.length) throw new Error("no Coaches Poll rankings in the database yet");

  let total = 0;
  for (const r of ranks) {
    let roster: any[] = [];
    try {
      roster = await cfbdFetch<any[]>(env, "/roster", { team: r.school, year: String(season) });
    } catch (e) {
      console.error(`[fantasy] roster fetch failed for ${r.school}:`, e);
      continue;
    }
    const stmts = [];
    for (const p of roster || []) {
      const pos = String(p.position || "").toUpperCase();
      if (!DRAFTABLE.includes(pos)) continue;
      const id = String(p.id ?? "");
      if (!id) continue;
      const name = [p.firstName, p.lastName].filter(Boolean).join(" ").trim() || p.name || "Unknown";
      stmts.push(env.DB.prepare(
        `INSERT INTO ff_players (season, player_id, name, team, position, jersey, poll_rank)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(season, player_id) DO UPDATE SET
           name=excluded.name, team=excluded.team, position=excluded.position,
           jersey=excluded.jersey, poll_rank=excluded.poll_rank`
      ).bind(season, id, name, r.school, pos, p.jersey != null ? String(p.jersey) : null, r.rank));
    }
    if (stmts.length) {
      for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
      total += stmts.length;
    }
  }
  console.log(`[fantasy] player pool: ${total} players from ${ranks.length} ranked teams`);
  return total;
}

// Head-to-head schedule. With no draft to finish, the schedule is built (and
// rebuilt) whenever the roster of managers changes, up until results exist.
async function ensureSchedule(env: Env, season: number) {
  const db = env.DB;
  const { results: mgrs } = await db.prepare(`SELECT id FROM ff_managers ORDER BY created_at, id`).all<{ id: number }>();
  const ids = (mgrs || []).map(m => m.id);
  if (ids.length < 2) return;

  const finals = await db.prepare(`SELECT COUNT(*) c FROM ff_matchups WHERE season=? AND final=1`)
    .bind(season).first<{ c: number }>();
  const known = await db.prepare(
    `SELECT COUNT(DISTINCT mgr) c FROM (
       SELECT home_manager AS mgr FROM ff_matchups WHERE season=?
       UNION SELECT away_manager FROM ff_matchups WHERE season=? AND away_manager IS NOT NULL)`
  ).bind(season, season).first<{ c: number }>();
  // Rebuild only while nothing has been settled, and only if the manager set changed.
  if ((finals?.c ?? 0) > 0) return;
  if ((known?.c ?? 0) === ids.length) return;

  const rounds = roundRobin(ids);
  const stmts = [db.prepare(`DELETE FROM ff_matchups WHERE season=?`).bind(season)];
  for (let w = 1, i = 0; w <= LAST_WEEK; w++, i++) {
    for (const [a, b] of rounds[i % rounds.length]) {
      const home = a ?? b;
      const away = a == null ? null : b;
      if (home == null) continue;
      stmts.push(db.prepare(
        `INSERT OR REPLACE INTO ff_matchups (season, week, home_manager, away_manager, home_points, away_points, final)
         VALUES (?,?,?,?,NULL,NULL,0)`
      ).bind(season, w, home, away));
    }
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  console.log(`[fantasy] schedule rebuilt for ${ids.length} managers`);
}

// ---- API ----

fantasyRoute.post("/join", async (c) => {
  const b = await c.req.json<{ code: string; name: string }>().catch(() => null);
  if (!b?.code || !b?.name) return c.json({ error: "code and name required" }, 400);
  if (!(await checkCode(c.env.DB, b.code))) return c.json({ error: "That invite code isn't right." }, 403);
  const name = b.name.trim().slice(0, 30);
  if (!name) return c.json({ error: "name required" }, 400);
  await c.env.DB.prepare(`INSERT OR IGNORE INTO ff_managers (name, created_at) VALUES (?,?)`)
    .bind(name, Math.floor(Date.now() / 1000)).run();
  const manager = await c.env.DB.prepare(`SELECT id, name FROM ff_managers WHERE name = ?`).bind(name).first();
  await ensureSchedule(c.env, await seasonOf(c.env)).catch(e => console.error("[fantasy] schedule:", e));
  return c.json({ manager });
});

fantasyRoute.get("/league", async (c) => {
  const env = c.env;
  const season = await seasonOf(env);
  const win = await editWindow(env.DB, season);
  const { results: managers } = await env.DB
    .prepare(
      `SELECT m.id, m.name, COUNT(s.player_id) AS squad
         FROM ff_managers m
         LEFT JOIN ff_squads s ON s.manager_id = m.id AND s.season = ? AND s.block = ?
        GROUP BY m.id ORDER BY m.created_at, m.id`
    ).bind(season, win.editBlock).all();
  const pool = await env.DB.prepare(`SELECT COUNT(*) c FROM ff_players WHERE season = ?`).bind(season).first<{ c: number }>();
  const rankedTeams = await env.DB
    .prepare(`SELECT COUNT(DISTINCT team) c FROM ff_players WHERE season = ?`).bind(season).first<{ c: number }>();
  const enriched = await env.DB
    .prepare(`SELECT COUNT(*) c FROM ff_enrich_log WHERE season = ?`).bind(season - 1).first<{ c: number }>();
  return c.json({
    season, priorSeason: season - 1,
    managers: managers || [],
    poolSize: pool?.c ?? 0, rankedTeams: rankedTeams?.c ?? 0, enrichedTeams: enriched?.c ?? 0,
    rosterSize: ROSTER_SIZE, starterSlots: STARTER_SLOTS, benchSlots: BENCH_SLOTS,
    blockWeeks: BLOCK_WEEKS, lastBlock: lastBlock(), minimums: MINIMUMS,
    ...win,
  });
});

const SORTS: Record<string, string> = {
  ppg: "s.ppg", fpts: "s.fpts", best: "s.best", boom: "s.boom", floor: "s.floor",
  games: "s.games", usage: "s.usage_overall", ppa: "s.ppa_avg", ppa_total: "s.ppa_total",
  wepa: "s.wepa", stars: "s.stars", carries: "s.rush_car", rec: "s.rec",
  rec_yds: "s.rec_yds", rush_yds: "s.rush_yds", pass_yds: "s.pass_yds",
  pace: "t.pace", sp_off: "t.sp_off_rating", talent: "t.talent",
  rank: "p.poll_rank", name: "p.name",
};

fantasyRoute.get("/players", async (c) => {
  const env = c.env;
  const season = await seasonOf(env);
  const prior = season - 1;
  const win = await editWindow(env.DB, season);
  const managerId = c.req.query("manager_id") ? Number(c.req.query("manager_id")) : null;
  const pos = (c.req.query("position") || "").toUpperCase();
  const search = (c.req.query("search") || "").trim();
  const team = (c.req.query("team") || "").trim();
  const provenOnly = c.req.query("proven") === "1";
  const limit = Math.min(600, Number(c.req.query("limit") || 200));
  const sortKey = SORTS[c.req.query("sort") || "ppg"] ? (c.req.query("sort") || "ppg") : "ppg";
  const asc = c.req.query("dir") === "asc";

  // The SELECT already uses numbered parameters (?1..?5) for the joins, and D1
  // will not mix numbered and positional placeholders in one statement — so
  // every filter appended here has to number itself off the bind array's
  // current length rather than emit a bare "?".
  const binds: any[] = [prior, season, win.editBlock, managerId ?? -1, season];
  const where: string[] = ["p.season = ?2"];
  if (pos && DRAFTABLE.includes(pos)) {
    binds.push(pos);
    where.push(`p.position = ?${binds.length}`);
  }
  if (team) {
    binds.push(team);
    where.push(`p.team = ?${binds.length}`);
  }
  if (search) {
    binds.push(`%${search}%`);
    const si = binds.length;
    binds.push(`%${search}%`);
    where.push(`(p.name LIKE ?${si} OR p.team LIKE ?${binds.length})`);
  }
  if (provenOnly) where.push("COALESCE(s.games,0) > 0");

  const col = SORTS[sortKey];
  const order = `${col} IS NULL, ${col} ${asc ? "ASC" : "DESC"}, p.poll_rank ASC, p.name ASC`;

  const { results } = await env.DB
    .prepare(
      `SELECT p.player_id, p.name, p.team, p.position, p.jersey, p.poll_rank,
              CASE WHEN q.player_id IS NULL THEN 0 ELSE 1 END AS mine,
              (SELECT COUNT(*) FROM ff_squads x WHERE x.season = p.season AND x.block = ?3 AND x.player_id = p.player_id) AS owners,
              s.games, s.fpts, s.ppg, s.best, s.floor, s.boom,
              s.pass_yds, s.pass_td, s.pass_int, s.rush_yds, s.rush_td, s.rush_car,
              s.rec, s.rec_yds, s.rec_td,
              s.usage_overall, s.usage_pass, s.usage_rush,
              s.ppa_avg, s.ppa_total, s.wepa, s.wepa_plays, s.stars, s.recruit_rating,
              t.sp_off_rating, t.sp_off_rank, t.pace, t.run_rate, t.talent, t.returning_ppa
         FROM ff_players p
         LEFT JOIN ff_player_stats s ON s.season = ?1 AND s.player_id = p.player_id
         LEFT JOIN ff_team_context t ON t.season = p.season AND t.team = p.team
         LEFT JOIN ff_squads q ON q.season = ?5 AND q.block = ?3 AND q.manager_id = ?4 AND q.player_id = p.player_id
        WHERE ${where.join(" AND ")}
        ORDER BY ${order}
        LIMIT ?${(binds.push(limit), binds.length)}`
    ).bind(...binds).all<any>();

  const seen: Record<string, number> = {};
  for (const p of results || []) {
    seen[p.position] = (seen[p.position] || 0) + 1;
    p.pos_rank = seen[p.position];
  }
  const enriched = await env.DB
    .prepare(`SELECT COUNT(*) c FROM ff_enrich_log WHERE season = ?`).bind(prior).first<{ c: number }>();
  return c.json({ season, priorSeason: prior, sort: sortKey, dir: asc ? "asc" : "desc",
    block: win.editBlock, enrichedTeams: enriched?.c ?? 0, players: results || [] });
});

fantasyRoute.get("/player/:playerId", async (c) => {
  const env = c.env;
  const season = await seasonOf(env);
  const prior = season - 1;
  const id = c.req.param("playerId");
  const row = await env.DB
    .prepare(
      `SELECT p.*, s.games, s.fpts, s.ppg, s.best, s.floor, s.boom, s.game_log,
              s.pass_yds, s.pass_td, s.pass_int, s.rush_yds, s.rush_td, s.rush_car,
              s.rec, s.rec_yds, s.rec_td, s.fum_lost,
              s.usage_overall, s.usage_pass, s.usage_rush,
              s.ppa_avg, s.ppa_total, s.wepa, s.wepa_plays, s.stars, s.recruit_rating,
              t.sp_off_rating, t.sp_off_rank, t.pace, t.run_rate, t.talent,
              t.returning_ppa, t.returning_usage
         FROM ff_players p
         LEFT JOIN ff_player_stats s ON s.season = ? AND s.player_id = p.player_id
         LEFT JOIN ff_team_context t ON t.season = p.season AND t.team = p.team
        WHERE p.season = ? AND p.player_id = ?`
    ).bind(prior, season, id).first<any>();
  if (!row) return c.json({ error: "not found" }, 404);

  let log: any[] = [];
  try { log = row.game_log ? JSON.parse(row.game_log) : []; } catch { log = []; }
  delete row.game_log;

  // Who else in the league is rostering him this block — the closest thing to
  // scarcity in a format where everyone can have everyone.
  const win = await editWindow(env.DB, season);
  const { results: owners } = await env.DB
    .prepare(
      `SELECT m.name FROM ff_squads s JOIN ff_managers m ON m.id = s.manager_id
        WHERE s.season=? AND s.block=? AND s.player_id=? ORDER BY m.name`
    ).bind(season, win.editBlock, id).all<{ name: string }>();

  return c.json({ season, priorSeason: prior, player: row, gameLog: log,
    owners: (owners || []).map(o => o.name) });
});

// The squad for the block a manager can currently edit.
fantasyRoute.get("/squad/:managerId", async (c) => {
  const env = c.env;
  const season = await seasonOf(env);
  const managerId = Number(c.req.param("managerId"));
  const win = await editWindow(env.DB, season);
  const block = c.req.query("block") ? Number(c.req.query("block")) : win.editBlock;
  await ensureSquad(env.DB, season, block, managerId);

  const { results: squad } = await env.DB
    .prepare(
      `SELECT s.player_id, p.name, p.team, p.position, p.jersey, p.poll_rank,
              st.ppg, st.fpts, st.games, st.boom, st.usage_overall, st.wepa, st.stars
         FROM ff_squads s
         JOIN ff_players p ON p.season = s.season AND p.player_id = s.player_id
         LEFT JOIN ff_player_stats st ON st.season = ? AND st.player_id = s.player_id
        WHERE s.season=? AND s.block=? AND s.manager_id=?
        ORDER BY CASE p.position WHEN 'QB' THEN 1 WHEN 'RB' THEN 2 WHEN 'FB' THEN 2
                 WHEN 'WR' THEN 3 WHEN 'TE' THEN 4 ELSE 5 END, p.name`
    ).bind(season - 1, season, block, managerId).all<any>();

  const legality = squadLegality((squad || []).map(s => s.position));
  return c.json({ season, block, managerId, squad: squad || [],
    rosterSize: ROSTER_SIZE, minimums: MINIMUMS, ...legality, ...win });
});

// Add or drop one player. Shared pool, so the only checks are the block being
// open, the roster cap, and the player existing.
fantasyRoute.post("/squad", async (c) => {
  const env = c.env;
  const b = await c.req
    .json<{ code: string; manager_id: number; player_id: string; remove?: boolean }>()
    .catch(() => null);
  if (!b?.code || !b?.manager_id || !b?.player_id) return c.json({ error: "bad request" }, 400);
  if (!(await checkCode(env.DB, b.code))) return c.json({ error: "bad invite code" }, 403);

  const season = await seasonOf(env);
  const win = await editWindow(env.DB, season);
  if (!win.open) {
    return c.json({ error: `Squads are locked for weeks ${win.editOpens}-${win.editCloses}. You can change your team again at the next window.` }, 409);
  }
  const block = win.editBlock;
  await ensureSquad(env.DB, season, block, b.manager_id);

  if (b.remove) {
    await env.DB.prepare(`DELETE FROM ff_squads WHERE season=? AND block=? AND manager_id=? AND player_id=?`)
      .bind(season, block, b.manager_id, b.player_id).run();
  } else {
    const p = await env.DB.prepare(`SELECT player_id FROM ff_players WHERE season=? AND player_id=?`)
      .bind(season, b.player_id).first();
    if (!p) return c.json({ error: "That player isn't in the pool." }, 400);
    const cnt = await env.DB.prepare(`SELECT COUNT(*) c FROM ff_squads WHERE season=? AND block=? AND manager_id=?`)
      .bind(season, block, b.manager_id).first<{ c: number }>();
    if ((cnt?.c ?? 0) >= ROSTER_SIZE) {
      return c.json({ error: `Your squad is full at ${ROSTER_SIZE}. Drop somebody first.` }, 409);
    }
    await env.DB.prepare(
      `INSERT OR IGNORE INTO ff_squads (season, block, manager_id, player_id, added_at) VALUES (?,?,?,?,?)`
    ).bind(season, block, b.manager_id, b.player_id, Math.floor(Date.now() / 1000)).run();
  }

  const { results: squad } = await env.DB
    .prepare(
      `SELECT p.position FROM ff_squads s JOIN ff_players p ON p.season=s.season AND p.player_id=s.player_id
        WHERE s.season=? AND s.block=? AND s.manager_id=?`
    ).bind(season, block, b.manager_id).all<{ position: string }>();
  return c.json({ ok: true, block, size: (squad || []).length, ...squadLegality((squad || []).map(s => s.position)) });
});

// Weekly lineup view — the squad for the block containing that week, plus any
// stats already posted.
fantasyRoute.get("/roster/:managerId", async (c) => {
  const env = c.env;
  const season = await seasonOf(env);
  const managerId = Number(c.req.param("managerId"));
  const week = c.req.query("week") ? Number(c.req.query("week")) : await resolveCurrentWeek(env.DB, season);
  const block = blockOf(week);
  await ensureSquad(env.DB, season, block, managerId);

  const { results: roster } = await env.DB
    .prepare(
      `SELECT sq.player_id, p.name, p.team, p.position, p.jersey, p.poll_rank,
              l.slot,
              s.points, s.pass_yds, s.pass_td, s.pass_int, s.rush_yds, s.rush_td,
              s.rec, s.rec_yds, s.rec_td, s.fum_lost
         FROM ff_squads sq
         JOIN ff_players p ON p.season = sq.season AND p.player_id = sq.player_id
         LEFT JOIN ff_lineups l ON l.season = sq.season AND l.week = ? AND l.manager_id = sq.manager_id AND l.player_id = sq.player_id
         LEFT JOIN ff_stats s ON s.season = sq.season AND s.week = ? AND s.player_id = sq.player_id
        WHERE sq.season = ? AND sq.block = ? AND sq.manager_id = ?
        ORDER BY CASE p.position WHEN 'QB' THEN 1 WHEN 'RB' THEN 2 WHEN 'FB' THEN 2
                 WHEN 'WR' THEN 3 WHEN 'TE' THEN 4 ELSE 5 END, p.name`
    ).bind(week, week, season, block, managerId).all<any>();

  let lineup: Record<string, string> = {};
  const hasSaved = (roster || []).some(r => r.slot);
  if (hasSaved) {
    for (const r of roster || []) if (r.slot && r.slot !== "BN") lineup[r.slot] = r.player_id;
  } else {
    lineup = autoLineup((roster || []).map(r => ({ player_id: r.player_id, position: r.position })));
  }

  const lockAt = await weekLock(env.DB, season, week);
  return c.json({
    season, week, block, managerId, roster: roster || [], lineup,
    starterSlots: STARTER_SLOTS, flexEligible: FLEX_ELIGIBLE,
    lockAt, locked: lockAt ? Date.now() >= new Date(lockAt).getTime() : false,
    saved: hasSaved,
  });
});

fantasyRoute.post("/lineup", async (c) => {
  const env = c.env;
  const b = await c.req
    .json<{ code: string; manager_id: number; week: number; starters: Record<string, string> }>()
    .catch(() => null);
  if (!b?.code || !b?.manager_id || !b?.week || !b?.starters) return c.json({ error: "bad request" }, 400);
  if (!(await checkCode(env.DB, b.code))) return c.json({ error: "bad invite code" }, 403);

  const season = await seasonOf(env);
  const lockAt = await weekLock(env.DB, season, b.week);
  if (lockAt && Date.now() >= new Date(lockAt).getTime()) {
    return c.json({ error: "Lineups are locked — the week's first game has kicked off." }, 409);
  }

  const { results: owned } = await env.DB
    .prepare(
      `SELECT sq.player_id, p.position FROM ff_squads sq
         JOIN ff_players p ON p.season = sq.season AND p.player_id = sq.player_id
        WHERE sq.season = ? AND sq.block = ? AND sq.manager_id = ?`
    ).bind(season, blockOf(b.week), b.manager_id).all<{ player_id: string; position: string }>();
  const byId = new Map((owned || []).map(o => [o.player_id, o.position]));

  const used = new Set<string>();
  const rows: Array<[string, string]> = [];
  for (const slot of STARTER_SLOTS) {
    const pid = b.starters[slot];
    if (!pid) continue;
    const pos = byId.get(pid);
    if (!pos) return c.json({ error: "You can only start players on your own squad." }, 400);
    if (used.has(pid)) return c.json({ error: "A player can't fill two slots." }, 400);
    const want = slot === "FLEX" ? FLEX_ELIGIBLE.concat("FB")
      : slot.startsWith("RB") ? ["RB", "FB"]
      : slot.startsWith("WR") ? ["WR"]
      : [slot];
    if (!want.includes(pos)) return c.json({ error: `A ${pos} can't start at ${slot}.` }, 400);
    used.add(pid);
    rows.push([slot, pid]);
  }

  const stmts = [env.DB.prepare(`DELETE FROM ff_lineups WHERE season=? AND week=? AND manager_id=?`)
    .bind(season, b.week, b.manager_id)];
  for (const [slot, pid] of rows) {
    stmts.push(env.DB.prepare(
      `INSERT INTO ff_lineups (season, week, manager_id, player_id, slot) VALUES (?,?,?,?,?)`
    ).bind(season, b.week, b.manager_id, pid, slot));
  }
  for (const o of owned || []) {
    if (!used.has(o.player_id)) {
      stmts.push(env.DB.prepare(
        `INSERT INTO ff_lineups (season, week, manager_id, player_id, slot) VALUES (?,?,?,?, 'BN')`
      ).bind(season, b.week, b.manager_id, o.player_id));
    }
  }
  await env.DB.batch(stmts);
  return c.json({ ok: true, started: rows.length });
});

fantasyRoute.get("/matchups", async (c) => {
  const env = c.env;
  const season = await seasonOf(env);
  await ensureSchedule(env, season).catch(e => console.error("[fantasy] schedule:", e));
  const week = c.req.query("week") ? Number(c.req.query("week")) : await resolveCurrentWeek(env.DB, season);
  const { results } = await env.DB
    .prepare(
      `SELECT x.week, x.home_manager, x.away_manager, x.home_points, x.away_points, x.final,
              h.name AS home_name, a.name AS away_name
         FROM ff_matchups x
         JOIN ff_managers h ON h.id = x.home_manager
         LEFT JOIN ff_managers a ON a.id = x.away_manager
        WHERE x.season = ? AND x.week = ? ORDER BY x.home_manager`
    ).bind(season, week).all();
  const lockAt = await weekLock(env.DB, season, week);
  return c.json({ season, week, block: blockOf(week), matchups: results || [], lockAt,
    locked: lockAt ? Date.now() >= new Date(lockAt).getTime() : false });
});

// ---- GET /live -----------------------------------------------------------
// Every matchup this week with points as they stand RIGHT NOW, plus the game
// state behind each starter.
//
// /matchups reports what settleWeek() last wrote, which is only refreshed when
// the fantasy scorer runs. This route recomputes totals from ff_stats on read
// and joins the live scoreboard, so a manager watching on Saturday afternoon
// sees the same numbers the page would show if it recomputed everything —
// without the read itself costing a CFBD call.
//
// It never writes and never marks anything final. Finality stays the sole
// business of settleWeek(), which has the completed-games check.
fantasyRoute.get("/live", async (c) => {
  const env = c.env;
  const db = env.DB;
  const season = await seasonOf(env);
  const week = c.req.query("week") ? Number(c.req.query("week")) : await resolveCurrentWeek(env.DB, season);
  const block = blockOf(week);

  // One pass over every rostered player in the block. The games LEFT JOIN can
  // duplicate a row if a team somehow appears in two games in one week; the
  // Map below keys by (manager, player) so a duplicate collapses instead of
  // double-counting the player's points.
  const { results: rows } = await db
    .prepare(
      `SELECT sq.manager_id, sq.player_id, p.name, p.position, p.team,
              l.slot AS slot, COALESCE(s.points, 0) AS points, s.updated_at AS stat_at,
              g.id AS game_id, g.completed AS completed,
              sb.status AS live_status, sb.period AS period, sb.clock AS clock,
              sb.home_team AS sb_home, sb.away_team AS sb_away
         FROM ff_squads sq
         JOIN ff_players p ON p.season = sq.season AND p.player_id = sq.player_id
         LEFT JOIN ff_lineups l ON l.season = sq.season AND l.week = ?
              AND l.manager_id = sq.manager_id AND l.player_id = sq.player_id
         LEFT JOIN ff_stats s ON s.season = sq.season AND s.week = ? AND s.player_id = sq.player_id
         LEFT JOIN games g ON g.season = sq.season AND g.week = ? AND g.season_type = 'regular'
              AND (g.home_team = p.team OR g.away_team = p.team)
         LEFT JOIN scoreboard_live sb ON sb.id = g.id
        WHERE sq.season = ? AND sq.block = ?`
    )
    .bind(week, week, week, season, block)
    .all<any>();

  interface Entry {
    player_id: string; name: string; position: string; team: string | null;
    slot: string | null; points: number;
    game_id: number | null; completed: boolean; live_status: string | null;
    period: number | null; clock: string | null;
  }
  const byManager = new Map<number, Map<string, Entry>>();
  let statAt: number | null = null;
  for (const r of rows || []) {
    const mgr = Number(r.manager_id);
    if (!byManager.has(mgr)) byManager.set(mgr, new Map());
    const key = String(r.player_id);
    const prev = byManager.get(mgr)!.get(key);
    if (prev && prev.game_id !== null) continue;   // keep the first real game row
    byManager.get(mgr)!.set(key, {
      player_id: key,
      name: r.name,
      position: r.position,
      team: r.team ?? null,
      slot: r.slot ?? null,
      points: Math.round(Number(r.points || 0) * 100) / 100,
      game_id: r.game_id === null || r.game_id === undefined ? null : Number(r.game_id),
      completed: Number(r.completed || 0) === 1,
      live_status: r.live_status ?? null,
      period: r.period === null || r.period === undefined ? null : Number(r.period),
      clock: r.clock ?? null,
    });
    const sa = r.stat_at === null || r.stat_at === undefined ? null : Number(r.stat_at);
    if (sa !== null && (statAt === null || sa > statAt)) statAt = sa;
  }

  // A player is still to come if his game exists and is not complete and the
  // scoreboard has not started it. "yet to play" and "playing now" are
  // different things to a manager staring at a deficit, so they stay separate.
  const stateOf = (e: Entry): "final" | "in_progress" | "upcoming" | "unknown" => {
    if (e.completed) return "final";
    if (e.game_id === null) return "unknown";
    const st = String(e.live_status || "").toLowerCase();
    if (st.includes("in") || st.includes("progress") || (e.period ?? 0) > 0) return "in_progress";
    return "upcoming";
  };

  const totals = new Map<number, { points: number; playing: number; upcoming: number; done: number }>();
  const rostersOut = new Map<number, any[]>();
  for (const [mgr, entries] of byManager) {
    const all = [...entries.values()];
    const saved = all.some(e => e.slot);
    const starters = saved
      ? new Set(all.filter(e => e.slot && e.slot !== "BN").map(e => e.player_id))
      : new Set(Object.values(autoLineup(all.map(e => ({ player_id: e.player_id, position: e.position })))));

    let points = 0, playing = 0, upcoming = 0, done = 0;
    const detail = all.map(e => {
      const state = stateOf(e);
      const starting = starters.has(e.player_id);
      if (starting) {
        points += e.points;
        if (state === "in_progress") playing++;
        else if (state === "upcoming") upcoming++;
        else if (state === "final") done++;
      }
      return {
        player_id: e.player_id, name: e.name, position: e.position, team: e.team,
        slot: e.slot ?? (starting ? "AUTO" : "BN"),
        starting, points: e.points, state,
        period: e.period, clock: e.clock,
      };
    });
    detail.sort((a, b) => Number(b.starting) - Number(a.starting) || b.points - a.points);
    totals.set(mgr, { points: Math.round(points * 100) / 100, playing, upcoming, done });
    rostersOut.set(mgr, detail);
  }

  const { results: ms } = await db
    .prepare(
      `SELECT x.home_manager, x.away_manager, x.final,
              h.name AS home_name, a.name AS away_name
         FROM ff_matchups x
         JOIN ff_managers h ON h.id = x.home_manager
         LEFT JOIN ff_managers a ON a.id = x.away_manager
        WHERE x.season = ? AND x.week = ? ORDER BY x.home_manager`
    )
    .bind(season, week)
    .all<any>();

  const side = (id: number | null) => {
    if (id === null || id === undefined) return null;
    const t = totals.get(id) ?? { points: 0, playing: 0, upcoming: 0, done: 0 };
    return { manager_id: id, ...t };
  };

  return c.json({
    season,
    week,
    block,
    // Mirrors settleWeek()'s own definition of done, rather than a second one.
    stats_updated_at: statAt,
    matchups: (ms || []).map(m => ({
      final: Number(m.final || 0) === 1,
      home: { name: m.home_name, ...(side(Number(m.home_manager)) as object) },
      away: m.away_manager === null || m.away_manager === undefined
        ? null
        : { name: m.away_name, ...(side(Number(m.away_manager)) as object) },
    })),
    rosters: Object.fromEntries([...rostersOut.entries()].map(([k, v]) => [String(k), v])),
  });
});

fantasyRoute.get("/standings", async (c) => {
  const env = c.env;
  const season = await seasonOf(env);
  await ensureSchedule(env, season).catch(e => console.error("[fantasy] schedule:", e));
  const { results } = await env.DB
    .prepare(
      `WITH sides AS (
         SELECT home_manager AS mgr, home_points AS pf, away_points AS pa FROM ff_matchups
          WHERE season = ? AND final = 1
         UNION ALL
         SELECT away_manager AS mgr, away_points AS pf, home_points AS pa FROM ff_matchups
          WHERE season = ? AND final = 1 AND away_manager IS NOT NULL
       )
       SELECT m.id, m.name,
              COALESCE(SUM(CASE WHEN s.pf > s.pa THEN 1 ELSE 0 END),0) AS wins,
              COALESCE(SUM(CASE WHEN s.pf < s.pa THEN 1 ELSE 0 END),0) AS losses,
              COALESCE(SUM(CASE WHEN s.pf = s.pa THEN 1 ELSE 0 END),0) AS ties,
              ROUND(COALESCE(SUM(s.pf),0),2) AS points_for,
              ROUND(COALESCE(SUM(s.pa),0),2) AS points_against
         FROM ff_managers m LEFT JOIN sides s ON s.mgr = m.id
        GROUP BY m.id ORDER BY wins DESC, points_for DESC`
    ).bind(season, season).all();
  return c.json({ season, standings: results || [] });
});

fantasyRoute.post("/admin/enrich", async (c) => {
  const b = await c.req.json<{ code: string }>().catch(() => null);
  if (!(await checkCode(c.env.DB, b?.code))) return c.json({ error: "bad invite code" }, 403);
  try {
    const season = await seasonOf(c.env);
    return c.json({ ok: true, ...(await enrichBatch(c.env, season)) });
  } catch (e: any) {
    return c.json({ error: String(e?.message || e) }, 500);
  }
});

fantasyRoute.post("/admin/pool", async (c) => {
  const b = await c.req.json<{ code: string }>().catch(() => null);
  if (!(await checkCode(c.env.DB, b?.code))) return c.json({ error: "bad invite code" }, 403);
  try {
    const n = await refreshFantasyPool(c.env);
    return c.json({ ok: true, players: n });
  } catch (e: any) {
    return c.json({ error: String(e?.message || e) }, 500);
  }
});

// ---- Scoring (cron) ----
// `weekOverride` lets the backfill walk earlier weeks; without it this scores
// whatever week we are in now.
export async function scoreFantasy(env: Env, weekOverride?: number): Promise<number> {
  const db = env.DB;
  const season = await seasonOf(env);
  const week = weekOverride ?? await resolveCurrentWeek(env.DB, season);

  let games: any[] = [];
  try {
    games = await cfbdFetch<any[]>(env, "/games/players", { year: String(season), week: String(week) });
  } catch (e) {
    console.error("[fantasy] /games/players failed:", e);
    return 0;
  }

  const rows = pivotPlayerStats(games);
  if (!rows.length) return 0;

  // Store the whole player pool, not just rostered players: /rankings ranks
  // everyone off these weekly rows, and a player nobody owned in week 3 still
  // needs a week 3 line once somebody picks him up in week 6.
  const { results: pool } = await db
    .prepare(`SELECT player_id FROM ff_players WHERE season = ?`)
    .bind(season).all<{ player_id: string }>();
  const poolIds = new Set((pool || []).map(o => String(o.player_id)));
  const keep = rows.filter(r => poolIds.has(String(r.player_id)));

  const ts = Math.floor(Date.now() / 1000);
  const stmts = keep.map(r => db.prepare(
    `INSERT INTO ff_stats (season, week, player_id, team, pass_yds, pass_td, pass_int,
       rush_yds, rush_td, rec, rec_yds, rec_td, fum_lost, points, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(season, week, player_id) DO UPDATE SET
       team=excluded.team, pass_yds=excluded.pass_yds, pass_td=excluded.pass_td,
       pass_int=excluded.pass_int, rush_yds=excluded.rush_yds, rush_td=excluded.rush_td,
       rec=excluded.rec, rec_yds=excluded.rec_yds, rec_td=excluded.rec_td,
       fum_lost=excluded.fum_lost, points=excluded.points, updated_at=excluded.updated_at`
  ).bind(season, week, r.player_id, r.team, r.pass_yds, r.pass_td, r.pass_int,
         r.rush_yds, r.rush_td, r.rec, r.rec_yds, r.rec_td, r.fum_lost, r.points, ts));
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));

  // Nothing to settle before anybody has a squad — and the backfill runs
  // over weeks that may pre-date every squad in the league.
  const anySquad = await db.prepare(`SELECT COUNT(*) c FROM ff_squads WHERE season = ?`).bind(season).first<{ c: number }>();
  if ((anySquad?.c ?? 0) > 0) await settleWeek(env, season, week);

  console.log(`[fantasy] week ${week}: stored ${keep.length} pool players`);
  return keep.length;
}

// Total each manager's starters and write the matchup result. Managers who
// never saved a lineup are scored off an auto-filled one so nobody gets a zero
// for inattention.
async function settleWeek(env: Env, season: number, week: number) {
  const db = env.DB;
  const block = blockOf(week);
  const { results: mgrs } = await db.prepare(`SELECT id FROM ff_managers`).all<{ id: number }>();
  const byMgr = new Map<number, number>();

  for (const m of mgrs || []) {
    const { results: sq } = await db
      .prepare(
        `SELECT sq.player_id, p.position, l.slot, COALESCE(s.points,0) AS points
           FROM ff_squads sq
           JOIN ff_players p ON p.season=sq.season AND p.player_id=sq.player_id
           LEFT JOIN ff_lineups l ON l.season=sq.season AND l.week=? AND l.manager_id=sq.manager_id AND l.player_id=sq.player_id
           LEFT JOIN ff_stats s ON s.season=sq.season AND s.week=? AND s.player_id=sq.player_id
          WHERE sq.season=? AND sq.block=? AND sq.manager_id=?`
      ).bind(week, week, season, block, m.id).all<any>();
    if (!sq || !sq.length) { byMgr.set(m.id, 0); continue; }

    const saved = sq.some(r => r.slot);
    let starters: string[];
    if (saved) starters = sq.filter(r => r.slot && r.slot !== "BN").map(r => r.player_id);
    else starters = Object.values(autoLineup(sq.map(r => ({ player_id: r.player_id, position: r.position }))));
    const set = new Set(starters);
    const total = sq.filter(r => set.has(r.player_id)).reduce((a, r) => a + Number(r.points || 0), 0);
    byMgr.set(m.id, Math.round(total * 100) / 100);
  }

  const pending = await db
    .prepare(`SELECT COUNT(*) c FROM games WHERE season = ? AND week = ? AND completed = 0`)
    .bind(season, week).first<{ c: number }>();
  const allDone = (pending?.c ?? 1) === 0;

  const { results: ms } = await db
    .prepare(`SELECT home_manager, away_manager FROM ff_matchups WHERE season = ? AND week = ?`)
    .bind(season, week).all<{ home_manager: number; away_manager: number | null }>();
  if (!ms || !ms.length) return;

  await db.batch(ms.map(m => db.prepare(
    `UPDATE ff_matchups SET home_points = ?, away_points = ?, final = ? WHERE season=? AND week=? AND home_manager=?`
  ).bind(
    byMgr.get(m.home_manager) ?? 0,
    m.away_manager == null ? null : (byMgr.get(m.away_manager) ?? 0),
    allDone ? 1 : 0, season, week, m.home_manager
  )));
}

// ---- in-season patch: pool-wide rankings ----

// Season-to-date usage and PPA for everyone in the pool. The scout enrichment
// only ever covered the PRIOR season; once games are being played, the
// interesting question is who is getting the touches now. Written with
// COALESCE so a team CFBD has no data for yet doesn't blank out numbers we
// already had.
export async function refreshCurrentUsage(env: Env, season: number): Promise<number> {
  const db = env.DB;
  const { results: teams } = await db
    .prepare(`SELECT DISTINCT team FROM ff_players WHERE season = ? ORDER BY team`)
    .bind(season).all<{ team: string }>();
  if (!teams || !teams.length) return 0;

  let touched = 0;
  for (const t of teams) {
    const team = t.team;
    const [usage, ppa] = await Promise.all([
      safe(cfbdFetch<any[]>(env, "/player/usage", { year: String(season), team }), `usage ${team}`),
      safe(cfbdFetch<any[]>(env, "/ppa/players/season", { year: String(season), team }), `ppa ${team}`),
    ]);

    // Two endpoints, one row per player — merge on athlete id before writing.
    const byId = new Map<string, any>();
    const get = (id: string) => {
      if (!byId.has(id)) byId.set(id, { player_id: id, team });
      return byId.get(id);
    };
    for (const u of usage || []) {
      if (!u?.id) continue;
      const p = get(String(u.id));
      p.usage_overall = u.usage?.overall ?? null;
      p.usage_pass = u.usage?.pass ?? null;
      p.usage_rush = u.usage?.rush ?? null;
    }
    for (const a of ppa || []) {
      if (!a?.id) continue;
      const p = get(String(a.id));
      p.ppa_avg = a.averagePPA?.all ?? null;
      p.ppa_total = a.totalPPA?.all ?? null;
    }
    if (!byId.size) continue;

    const ts = Math.floor(Date.now() / 1000);
    const stmts = [...byId.values()].map(p => db.prepare(
      `INSERT INTO ff_player_stats (season, player_id, team, usage_overall, usage_pass, usage_rush, ppa_avg, ppa_total, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(season, player_id) DO UPDATE SET
         team=excluded.team,
         usage_overall=COALESCE(excluded.usage_overall, ff_player_stats.usage_overall),
         usage_pass=COALESCE(excluded.usage_pass, ff_player_stats.usage_pass),
         usage_rush=COALESCE(excluded.usage_rush, ff_player_stats.usage_rush),
         ppa_avg=COALESCE(excluded.ppa_avg, ff_player_stats.ppa_avg),
         ppa_total=COALESCE(excluded.ppa_total, ff_player_stats.ppa_total),
         updated_at=excluded.updated_at`
    ).bind(season, p.player_id, team, p.usage_overall ?? null, p.usage_pass ?? null, p.usage_rush ?? null,
           p.ppa_avg ?? null, p.ppa_total ?? null, ts));
    for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
    touched += stmts.length;
  }
  console.log(`[fantasy] current-season usage/PPA refreshed for ${touched} players`);
  return touched;
}

// Pool-wide leaderboard built from the weekly ff_stats rows rather than the
// prior-season ff_player_stats snapshot — the aggregates (ppg, boom/dud
// counts, stdev, last3 vs prev3) are computed here instead of in SQL so a
// player's whole game log comes back in the same response.
fantasyRoute.get("/rankings", async (c) => {
  const env = c.env;
  const season = await seasonOf(env);
  const week = await resolveCurrentWeek(env.DB, season);
  const from = Math.max(1, Number(c.req.query("from") || 1));
  const to = Math.min(LAST_WEEK, Number(c.req.query("to") || LAST_WEEK));
  const pos = (c.req.query("position") || "").toUpperCase();
  const team = (c.req.query("team") || "").trim();
  const minGames = Number(c.req.query("min_games") || 0);
  const limit = Math.min(2000, Number(c.req.query("limit") || 1200));
  const managerId = c.req.query("manager_id") ? Number(c.req.query("manager_id")) : null;
  const block = blockOf(week);

  const { results: weekly } = await env.DB
    .prepare(
      `SELECT s.player_id, s.week, s.points
       FROM ff_stats s
       JOIN ff_players p ON p.season = s.season AND p.player_id = s.player_id
      WHERE s.season = ? AND s.week BETWEEN ? AND ?
      ORDER BY s.player_id, s.week`
    ).bind(season, from, to).all<{ player_id: string; week: number; points: number }>();
  if (!weekly || !weekly.length) {
    return c.json({ season, week, weeks: [], players: [], note: "no weekly stats stored yet" });
  }

  const byPlayer = new Map<string, number[]>();
  for (const r of weekly) {
    const arr = byPlayer.get(r.player_id) || [];
    arr.push(Number(r.points) || 0);
    byPlayer.set(r.player_id, arr);
  }

  const binds: any[] = [season, block, managerId ?? -1, season];
  const where: string[] = ["p.season = ?1"];
  if (pos && DRAFTABLE.includes(pos)) {
    binds.push(pos);
    where.push(`p.position = ?${binds.length}`);
  }
  if (team) {
    binds.push(team);
    where.push(`p.team = ?${binds.length}`);
  }

  const { results: meta } = await env.DB
    .prepare(
      `SELECT p.player_id, p.name, p.team, p.position, p.jersey, p.poll_rank,
            CASE WHEN q.player_id IS NULL THEN 0 ELSE 1 END AS mine,
            (SELECT COUNT(*) FROM ff_squads x WHERE x.season = p.season AND x.block = ?2 AND x.player_id = p.player_id) AS owners,
            s.usage_overall, s.usage_pass, s.usage_rush, s.ppa_avg, s.ppa_total,
            s.wepa, s.wepa_plays, s.stars, s.recruit_rating,
            t.sp_off_rating, t.sp_off_rank, t.pace, t.run_rate, t.talent, t.returning_ppa
       FROM ff_players p
       LEFT JOIN ff_player_stats s ON s.season = p.season AND s.player_id = p.player_id
       LEFT JOIN ff_team_context t ON t.season = p.season AND t.team = p.team
       LEFT JOIN ff_squads q ON q.season = ?4 AND q.block = ?2 AND q.manager_id = ?3 AND q.player_id = p.player_id
      WHERE ${where.join(" AND ")}`
    ).bind(...binds).all<any>();

  const avg = (a: number[]) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const players = (meta || []).map(p => {
    const pts = byPlayer.get(p.player_id) || [];
    const games = pts.length;
    const fpts = pts.reduce((a, b) => a + b, 0);
    const ppg = games ? fpts / games : 0;
    const variance = games > 1 ? pts.reduce((a, b) => a + (b - ppg) ** 2, 0) / (games - 1) : null;
    const last3arr = pts.slice(-3);
    const prev3arr = pts.slice(-6, -3);
    return {
      ...p,
      games,
      fpts: Math.round(fpts * 10) / 10,
      ppg: Math.round(ppg * 10) / 10,
      best: games ? Math.round(Math.max(...pts) * 10) / 10 : 0,
      floor: games ? Math.round(Math.min(...pts) * 10) / 10 : 0,
      boom: pts.filter(v => v >= 20).length,
      dud: pts.filter(v => v < 5).length,
      stdev: variance == null ? null : Math.round(Math.sqrt(variance) * 10) / 10,
      last3: last3arr.length ? Math.round(avg(last3arr)! * 10) / 10 : null,
      prev3: prev3arr.length ? Math.round(avg(prev3arr)! * 10) / 10 : null,
      game_log: pts,
    };
  })
    .filter(p => p.games >= minGames)
    .sort((a, b) => b.ppg - a.ppg || (a.poll_rank ?? 99) - (b.poll_rank ?? 99))
    .slice(0, limit);

  const weeks = [...new Set(weekly.map(r => r.week))].sort((a, b) => a - b);
  return c.json({ season, week, from, to, weeks, count: players.length, players });
});

// The league started mid-season, so ff_stats has holes. This walks the missing
// weeks a few at a time — a subrequest budget won't survive fourteen
// /games/players calls in one invocation — and is safe to call repeatedly
// until `remaining` hits zero.
fantasyRoute.post("/admin/backfill", async (c) => {
  const env = c.env;
  const b = await c.req.json<{ code: string; weeks?: number }>().catch(() => null);
  if (!(await checkCode(env.DB, b?.code))) return c.json({ error: "bad invite code" }, 403);

  const season = await seasonOf(env);
  const current = Math.min(LAST_WEEK, await resolveCurrentWeek(env.DB, season));
  const { results: done } = await env.DB
    .prepare(`SELECT DISTINCT week FROM ff_stats WHERE season = ? ORDER BY week`)
    .bind(season).all<{ week: number }>();
  const haveWeeks = new Set((done || []).map(r => Number(r.week)));

  const todo: number[] = [];
  for (let w = 1; w <= current; w++) if (!haveWeeks.has(w)) todo.push(w);
  const take = todo.slice(0, Number(b?.weeks) || 3);

  const scored: Record<number, number> = {};
  for (const w of take) {
    scored[w] = await scoreFantasy(env, w).catch(e => {
      console.error(`[fantasy] backfill week ${w}:`, e);
      return 0;
    });
  }

  // First pass only: seed current-season usage/PPA alongside the stats so the
  // rankings page has context columns on its very first load.
  if (!haveWeeks.size) await refreshCurrentUsage(env, season).catch(e => console.error("[fantasy] usage:", e));

  return c.json({
    season, currentWeek: current, scored,
    done: haveWeeks.size + take.length, total: current,
    remaining: Math.max(0, todo.length - take.length),
  });
});

// A watchlist, not a draft board — nobody is on the clock, so the queue is
// just a manager's private shortlist out of the shared pool.
fantasyRoute.get("/queue/:managerId", async (c) => {
  const season = await seasonOf(c.env);
  const managerId = Number(c.req.param("managerId"));
  const { results } = await c.env.DB
    .prepare(
      `SELECT q.player_id, q.rank, p.name, p.team, p.position
       FROM ff_queue q
       JOIN ff_players p ON p.season = q.season AND p.player_id = q.player_id
      WHERE q.season = ? AND q.manager_id = ?
      ORDER BY q.rank, p.name`
    ).bind(season, managerId).all();
  return c.json({ season, managerId, queue: results || [] });
});

fantasyRoute.post("/queue", async (c) => {
  const env = c.env;
  const b = await c.req
    .json<{ code: string; manager_id: number; player_id: string; remove?: boolean }>()
    .catch(() => null);
  if (!b?.code || !b?.manager_id || !b?.player_id) return c.json({ error: "bad request" }, 400);
  if (!(await checkCode(env.DB, b.code))) return c.json({ error: "bad invite code" }, 403);

  const season = await seasonOf(env);
  if (b.remove) {
    await env.DB.prepare(`DELETE FROM ff_queue WHERE season=? AND manager_id=? AND player_id=?`)
      .bind(season, b.manager_id, b.player_id).run();
    return c.json({ ok: true, removed: true });
  }

  // Append at the end; re-queuing somebody already on the list is a no-op so
  // it never reshuffles an order the manager set.
  const max = await env.DB.prepare(`SELECT COALESCE(MAX(rank), 0) r FROM ff_queue WHERE season=? AND manager_id=?`)
    .bind(season, b.manager_id).first<{ r: number }>();
  await env.DB.prepare(
    `INSERT INTO ff_queue (season, manager_id, player_id, rank) VALUES (?,?,?,?)
     ON CONFLICT(season, manager_id, player_id) DO NOTHING`
  ).bind(season, b.manager_id, b.player_id, (max?.r ?? 0) + 1).run();
  return c.json({ ok: true });
});

// Organizer-only: remove a manager who joined by mistake or dropped out.
// Gated on a separate admin_key rather than the shared invite code, because
// everybody in the league knows the invite code.
fantasyRoute.post("/admin/manager", async (c) => {
  const env = c.env;
  const b = await c.req.json<{ admin_key: string; remove: number; force?: boolean }>().catch(() => null);
  if (!b || !(await verifyAdminKey(env, b.admin_key)).ok) return c.json({ error: "bad organizer key" }, 403);

  const id = Number(b.remove);
  if (!id) return c.json({ error: "remove (manager id) required" }, 400);

  const season = await seasonOf(env);
  const finals = await env.DB
    .prepare(`SELECT COUNT(*) c FROM ff_matchups WHERE season=? AND final=1 AND (home_manager=? OR away_manager=?)`)
    .bind(season, id, id).first<{ c: number }>();
  if ((finals?.c ?? 0) > 0 && !b.force) {
    return c.json({ error: "That manager has finalized results this season. Send force:true to remove anyway." }, 409);
  }

  // Drop everything that hangs off the manager (favorites included — they are
  // manager-scoped now), then clear the unplayed fixtures so ensureSchedule
  // rebuilds the round robin for whoever is left.
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM ff_squads WHERE manager_id=?`).bind(id),
    env.DB.prepare(`DELETE FROM ff_lineups WHERE manager_id=?`).bind(id),
    env.DB.prepare(`DELETE FROM ff_queue WHERE manager_id=?`).bind(id),
    env.DB.prepare(`DELETE FROM favorite_teams WHERE manager_id=?`).bind(id),
    env.DB.prepare(`DELETE FROM ff_managers WHERE id=?`).bind(id),
    env.DB.prepare(`DELETE FROM ff_matchups WHERE season=? AND final=0`).bind(season),
  ]);
  await ensureSchedule(env, season).catch(e => console.error("[fantasy] reschedule:", e));
  return c.json({ ok: true, removed: id });
});
