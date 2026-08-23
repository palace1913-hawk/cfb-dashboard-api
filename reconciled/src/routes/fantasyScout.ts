import { cfbdFetch } from "../lib/cfbd";
import { pivotPlayerStats, fantasyPoints } from "./fantasy";

// Draft-board enrichment.
//
// The draft happens in the preseason, so the only honest signal about a player
// is what he actually did LAST season plus how his team is projected. This
// pulls six per-team endpoints and three league-wide ones, then flattens
// everything onto one row per player so the board can sort on any of it.
//
// Deliberately NOT a projection model: every column is a real measured number
// from last season, labelled as such. The default sort is last season's
// fantasy points per game, which is the most defensible ordering available
// without inventing projections.

const BATCH_TEAMS = 4; // per admin/enrich call, keeps subrequests well under any plan limit

function n(v: any): number {
  const x = parseFloat(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(x) ? x : 0;
}
function r2(v: number): number { return Math.round(v * 100) / 100; }

// One /games/players call per team returns every box score that team played.
// Pivoting each game separately gives a real per-game fantasy log, which is
// what powers PPG, boom rate, floor and the sparkline on the player card.
export function buildGameLogs(games: any[], team: string) {
  const byPlayer = new Map<string, any>();
  for (const g of games || []) {
    const teams = g.teams || [];
    const side = teams.find((t: any) => t.team === team);
    if (!side) continue;
    const opp = teams.find((t: any) => t.team !== team);
    // pivotPlayerStats is the same function that scores live weeks, so a
    // player's historical points are computed by identical rules.
    const rows = pivotPlayerStats([{ id: g.id, teams: [side] }]);
    for (const row of rows) {
      let p = byPlayer.get(row.player_id);
      if (!p) {
        p = {
          player_id: row.player_id, name: row.name, team,
          games: 0, pass_yds: 0, pass_td: 0, pass_int: 0, rush_yds: 0, rush_td: 0,
          rush_car: 0, rec: 0, rec_yds: 0, rec_td: 0, fum_lost: 0, fpts: 0, log: [],
        };
        byPlayer.set(row.player_id, p);
      }
      // A player with a completely empty line still appeared; count the game
      // only if he registered any tracked stat, otherwise PPG gets diluted by
      // games he never touched the ball.
      const touched = row.pass_yds || row.rush_yds || row.rec_yds || row.pass_td ||
        row.rush_td || row.rec_td || row.rec || row.pass_int || row.fum_lost;
      if (!touched) continue;
      p.games++;
      p.pass_yds += row.pass_yds; p.pass_td += row.pass_td; p.pass_int += row.pass_int;
      p.rush_yds += row.rush_yds; p.rush_td += row.rush_td;
      p.rec += row.rec; p.rec_yds += row.rec_yds; p.rec_td += row.rec_td;
      p.fum_lost += row.fum_lost;
      p.fpts += row.points;
      p.log.push({ g: g.id, o: opp ? opp.team : null, p: r2(row.points) });
    }
  }
  for (const p of byPlayer.values()) {
    p.fpts = r2(p.fpts);
    p.ppg = p.games ? r2(p.fpts / p.games) : 0;
    const pts = p.log.map((x: any) => x.p);
    p.best = pts.length ? r2(Math.max(...pts)) : 0;
    p.floor = pts.length ? r2(Math.min(...pts)) : 0;
    // "Boom" games — 20+ fantasy points is the conventional threshold for a
    // week-winning performance at any skill position.
    p.boom = pts.filter((x: number) => x >= 20).length;
    p.log.sort((a: any, b: any) => a.g - b.g);
  }
  return [...byPlayer.values()];
}

// Rushing attempts aren't in the fantasy pivot (they don't score), but carries
// are the single best opportunity signal for a back, so pull them separately.
function carriesByPlayer(games: any[], team: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const g of games || []) {
    const side = (g.teams || []).find((t: any) => t.team === team);
    if (!side) continue;
    for (const cat of side.categories || []) {
      if (String(cat.name || "").toLowerCase() !== "rushing") continue;
      for (const ty of cat.types || []) {
        if (String(ty.name || "").toUpperCase() !== "CAR") continue;
        for (const a of ty.athletes || []) {
          const id = String(a.id ?? "");
          out.set(id, (out.get(id) || 0) + n(a.stat));
        }
      }
    }
  }
  return out;
}

export async function safe<T>(p: Promise<T>, label: string): Promise<T | null> {
  try { return await p; } catch (e) { console.error(`[scout] ${label} failed:`, e); return null; }
}

// League-wide team context — three calls total, refreshed whenever enrichment
// starts from scratch.
export async function refreshTeamContext(env: Env, season: number, prior: number) {
  const [sp, talent, ret] = await Promise.all([
    safe(cfbdFetch<any[]>(env, "/ratings/sp", { year: String(prior) }), "ratings/sp"),
    safe(cfbdFetch<any[]>(env, "/talent", { year: String(season) }), "talent"),
    safe(cfbdFetch<any[]>(env, "/player/returning", { year: String(season) }), "player/returning"),
  ]);
  const rows = new Map<string, any>();
  const get = (t: string) => {
    if (!rows.has(t)) rows.set(t, { team: t });
    return rows.get(t);
  };
  for (const s of sp || []) {
    if (!s?.team) continue;
    const row = get(s.team);
    row.sp_off_rating = s.offense?.rating ?? null;
    row.sp_off_rank = s.offense?.ranking ?? null;
    row.pace = s.offense?.pace ?? null;
    row.run_rate = s.offense?.runRate ?? null;
  }
  for (const t of talent || []) if (t?.team) get(t.team).talent = t.talent ?? null;
  for (const r of ret || []) {
    if (!r?.team) continue;
    const row = get(r.team);
    row.returning_ppa = r.percentPPA ?? null;
    row.returning_usage = r.usage ?? null;
  }
  const stmts = [...rows.values()].map(r => env.DB.prepare(
    `INSERT INTO ff_team_context (season, team, sp_off_rating, sp_off_rank, pace, run_rate, talent, returning_ppa, returning_usage)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(season, team) DO UPDATE SET
       sp_off_rating=excluded.sp_off_rating, sp_off_rank=excluded.sp_off_rank, pace=excluded.pace,
       run_rate=excluded.run_rate, talent=excluded.talent,
       returning_ppa=excluded.returning_ppa, returning_usage=excluded.returning_usage`
  ).bind(season, r.team, r.sp_off_rating ?? null, r.sp_off_rank ?? null, r.pace ?? null,
         r.run_rate ?? null, r.talent ?? null, r.returning_ppa ?? null, r.returning_usage ?? null));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return stmts.length;
}

// Enrich one team: 6 CFBD calls, all scoped to that school.
async function enrichTeam(env: Env, team: string, season: number, prior: number) {
  const [box, usage, ppa, wepaPass, wepaRush, recruits] = await Promise.all([
    safe(cfbdFetch<any[]>(env, "/games/players", { year: String(prior), team }), `games/players ${team}`),
    safe(cfbdFetch<any[]>(env, "/player/usage", { year: String(prior), team }), `usage ${team}`),
    safe(cfbdFetch<any[]>(env, "/ppa/players/season", { year: String(prior), team }), `ppa ${team}`),
    safe(cfbdFetch<any[]>(env, "/wepa/players/passing", { year: String(prior), team }), `wepa pass ${team}`),
    safe(cfbdFetch<any[]>(env, "/wepa/players/rushing", { year: String(prior), team }), `wepa rush ${team}`),
    safe(cfbdFetch<any[]>(env, "/recruiting/players", { team }), `recruiting ${team}`),
  ]);

  const logs = buildGameLogs(box || [], team);
  const carries = carriesByPlayer(box || [], team);
  const byId = new Map(logs.map(l => [l.player_id, l]));
  const blank = (id: string, name?: string) => {
    if (!byId.has(id)) byId.set(id, {
      player_id: id, name: name || "", team, games: 0, pass_yds: 0, pass_td: 0, pass_int: 0,
      rush_yds: 0, rush_td: 0, rec: 0, rec_yds: 0, rec_td: 0, fum_lost: 0,
      fpts: 0, ppg: 0, best: 0, floor: 0, boom: 0, log: [],
    });
    return byId.get(id);
  };

  for (const u of usage || []) {
    if (!u?.id) continue;
    const p = blank(String(u.id), u.name);
    p.usage_overall = u.usage?.overall ?? null;
    p.usage_pass = u.usage?.pass ?? null;
    p.usage_rush = u.usage?.rush ?? null;
  }
  for (const a of ppa || []) {
    if (!a?.id) continue;
    const p = blank(String(a.id), a.name);
    p.ppa_avg = a.averagePPA?.all ?? null;
    p.ppa_total = a.totalPPA?.all ?? null;
  }
  // WEPA is opponent-adjusted, so a back who feasted on a soft schedule is
  // discounted against one who produced against real defenses. Passing and
  // rushing are separate endpoints; a dual-threat QB earns both.
  for (const w of [...(wepaPass || []), ...(wepaRush || [])]) {
    const id = String(w?.athleteId ?? "");
    if (!id) continue;
    const p = blank(id, w.athleteName);
    p.wepa = (p.wepa || 0) + n(w.wepa);
    p.wepa_plays = (p.wepa_plays || 0) + n(w.plays);
  }
  // Recruiting stars are the only signal for a true freshman with no snaps.
  for (const rc of recruits || []) {
    const id = rc?.athleteId ? String(rc.athleteId) : "";
    if (!id) continue;
    const p = blank(id, rc.name);
    p.stars = rc.stars ?? null;
    p.recruit_rating = rc.rating ?? null;
  }
  for (const [id, car] of carries) { const p = byId.get(id); if (p) p.rush_car = car; }

  const ts = Math.floor(Date.now() / 1000);
  const stmts = [...byId.values()].map(p => env.DB.prepare(
    `INSERT INTO ff_player_stats (season, player_id, team, games, pass_yds, pass_td, pass_int,
       rush_yds, rush_td, rush_car, rec, rec_yds, rec_td, fum_lost, fpts, ppg, best, floor, boom,
       game_log, usage_overall, usage_pass, usage_rush, ppa_avg, ppa_total, wepa, wepa_plays,
       stars, recruit_rating, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(season, player_id) DO UPDATE SET
       team=excluded.team, games=excluded.games, pass_yds=excluded.pass_yds, pass_td=excluded.pass_td,
       pass_int=excluded.pass_int, rush_yds=excluded.rush_yds, rush_td=excluded.rush_td,
       rush_car=excluded.rush_car, rec=excluded.rec, rec_yds=excluded.rec_yds, rec_td=excluded.rec_td,
       fum_lost=excluded.fum_lost, fpts=excluded.fpts, ppg=excluded.ppg, best=excluded.best,
       floor=excluded.floor, boom=excluded.boom, game_log=excluded.game_log,
       usage_overall=COALESCE(excluded.usage_overall, ff_player_stats.usage_overall),
       usage_pass=COALESCE(excluded.usage_pass, ff_player_stats.usage_pass),
       usage_rush=COALESCE(excluded.usage_rush, ff_player_stats.usage_rush),
       ppa_avg=COALESCE(excluded.ppa_avg, ff_player_stats.ppa_avg),
       ppa_total=COALESCE(excluded.ppa_total, ff_player_stats.ppa_total),
       wepa=COALESCE(excluded.wepa, ff_player_stats.wepa),
       wepa_plays=COALESCE(excluded.wepa_plays, ff_player_stats.wepa_plays),
       stars=COALESCE(excluded.stars, ff_player_stats.stars),
       recruit_rating=COALESCE(excluded.recruit_rating, ff_player_stats.recruit_rating),
       updated_at=excluded.updated_at`
  ).bind(prior, p.player_id, team, p.games || 0, p.pass_yds || 0, p.pass_td || 0, p.pass_int || 0,
         p.rush_yds || 0, p.rush_td || 0, p.rush_car || 0, p.rec || 0, p.rec_yds || 0, p.rec_td || 0,
         p.fum_lost || 0, p.fpts || 0, p.ppg || 0, p.best || 0, p.floor || 0, p.boom || 0,
         p.log && p.log.length ? JSON.stringify(p.log) : null,
         p.usage_overall ?? null, p.usage_pass ?? null, p.usage_rush ?? null,
         p.ppa_avg ?? null, p.ppa_total ?? null, p.wepa ?? null, p.wepa_plays ?? null,
         p.stars ?? null, p.recruit_rating ?? null, ts));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));

  await env.DB.prepare(
    `INSERT INTO ff_enrich_log (season, team, done_at) VALUES (?,?,?)
     ON CONFLICT(season, team) DO UPDATE SET done_at=excluded.done_at`
  ).bind(prior, team, ts).run();

  return stmts.length;
}

// Batched so the UI can show a progress bar and no single request runs long.
export async function enrichBatch(env: Env, season: number) {
  const prior = season - 1;
  const { results: pending } = await env.DB
    .prepare(
      `SELECT DISTINCT p.team FROM ff_players p
        WHERE p.season = ?
          AND p.team NOT IN (SELECT team FROM ff_enrich_log WHERE season = ?)
        ORDER BY p.team LIMIT ?`
    ).bind(season, prior, BATCH_TEAMS).all<{ team: string }>();

  const totalRow = await env.DB
    .prepare(`SELECT COUNT(DISTINCT team) c FROM ff_players WHERE season = ?`).bind(season).first<{ c: number }>();
  const doneRow = await env.DB
    .prepare(`SELECT COUNT(*) c FROM ff_enrich_log WHERE season = ?`).bind(prior).first<{ c: number }>();

  // First batch also refreshes league-wide team context.
  if ((doneRow?.c ?? 0) === 0) await refreshTeamContext(env, season, prior).catch(e => console.error("[scout] context:", e));

  let players = 0;
  const teams: string[] = [];
  for (const t of pending || []) {
    players += await enrichTeam(env, t.team, season, prior).catch(e => {
      console.error(`[scout] enrich ${t.team} failed:`, e); return 0;
    });
    teams.push(t.team);
  }

  const done = (doneRow?.c ?? 0) + teams.length;
  const total = totalRow?.c ?? 0;
  return { teams, players, done, total, remaining: Math.max(0, total - done), priorSeason: prior };
}
