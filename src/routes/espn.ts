import { Hono } from "hono";
import { runEspnBackfill, espnStatus } from "../cron/refreshEspn";
import { runRefreshEspnRosters, runRefreshEspnNews } from "../cron/refreshEspn";
import { diffInjuries, normalizeInjuryStatus, normalizePlayerName, playerMatchKey as matchKey, INJURY_STATUSES } from "../lib/espn";
import { verifyAdminKey } from "../lib/adminAuth";

/**
 * ESPN layer — admin and read routes.
 *
 * The ingest jobs otherwise only exist on their crons (Wed-Sat hourly for
 * rosters, 4x daily for news). Without a manual handle, a failed Saturday run
 * would sit broken until the following Wednesday with no way to retry it — the
 * exact gap that bit the scouting jobs.
 */
export const espnRoute = new Hono<{ Bindings: Env }>();

/** Returns a 403 Response when the key is wrong, or null when it is fine. */
async function denyUnlessAdmin(c: any): Promise<Response | null> {
  const b: any = await c.req.json().catch(() => null);
  if (!b || !(await verifyAdminKey(c.env, b.admin_key)).ok) {
    return c.json({ error: "bad organizer key" }, 403);
  }
  return null;
}

/**
 * Run an ingest job on demand. Bounded like the crons: one call does one batch
 * and reports whether more remains, so the caller polls rather than the Worker
 * trying to fetch 138 rosters inside one request.
 */
espnRoute.post("/admin/run", async (c) => {
  const denied = await denyUnlessAdmin(c);
  if (denied) return denied;

  const b: any = await c.req.json().catch(() => ({}));
  const job = String(b?.job ?? "backfill").trim().toLowerCase();
  const passes = Math.min(6, Math.max(1, Number(b?.passes) || 1));

  const t0 = Date.now();
  try {
    if (job === "rosters") {
      // Each pass is one bounded batch of teams; loop here so a caller can ask
      // for a few without waiting on the hourly cron.
      for (let i = 0; i < passes; i++) await runRefreshEspnRosters(c.env);
      return c.json({ ok: true, job, passes, ms: Date.now() - t0, status: await espnStatus(c.env) });
    }
    if (job === "news") {
      await runRefreshEspnNews(c.env);
      return c.json({ ok: true, job, ms: Date.now() - t0, status: await espnStatus(c.env) });
    }
    if (job === "backfill") {
      const out = await runEspnBackfill(c.env, { maxSteps: passes * 2 });
      return c.json({ ok: true, job, ms: Date.now() - t0, ...out, status: await espnStatus(c.env) });
    }
    return c.json({ error: "job must be one of: rosters, news, backfill" }, 400);
  } catch (e: any) {
    return c.json({ error: "job threw", job, message: String(e?.message || e), ms: Date.now() - t0 }, 500);
  }
});

/** Read-only ingest state. Same key — it exposes failure detail. */
espnRoute.post("/admin/status", async (c) => {
  const denied = await denyUnlessAdmin(c);
  if (denied) return denied;
  return c.json(await espnStatus(c.env));
});

/**
 * Current injuries. Open, like the other read routes — it is public roster
 * information, not anybody's private data.
 */
espnRoute.get("/injuries", async (c) => {
  const season = Number(c.req.query("season")) || Number(c.env.CFBD_SEASON);
  const team = (c.req.query("team") || "").trim();
  const binds: any[] = [season];
  let where = `season = ? AND status <> 'active'`;
  if (team) { where += ` AND team = ?`; binds.push(team); }
  const { results } = await c.env.DB.prepare(
    `SELECT player, team, position, status, detail, first_seen, last_seen
       FROM injury_status WHERE ${where}
      ORDER BY CASE status WHEN 'out' THEN 0 WHEN 'doubtful' THEN 1
                           WHEN 'questionable' THEN 2 ELSE 3 END, team, player`
  ).bind(...binds).all<any>();
  return c.json({ season, team: team || null, count: (results || []).length, injuries: results || [] });
});

/**
 * One player's injury history for the season — the whole reason the ledger
 * exists. Three entries here means three separate injuries, not one long one.
 */
espnRoute.get("/injuries/history", async (c) => {
  const season = Number(c.req.query("season")) || Number(c.env.CFBD_SEASON);
  const player = (c.req.query("player") || "").trim();
  const athleteId = (c.req.query("athlete_id") || "").trim();
  if (!player && !athleteId) return c.json({ error: "player or athlete_id required" }, 400);

  const { results } = await c.env.DB.prepare(
    `SELECT week, player, team, position, status, prev_status, detail, observed_at
       FROM injury_events
      WHERE season = ? AND ${athleteId ? "athlete_id = ?" : "player = ?"}
      ORDER BY observed_at`
  ).bind(season, athleteId || player).all<any>();

  const rows = (results || []) as any[];
  // Count only transitions INTO an unavailable state — that is the number a
  // person means when they ask "how many times has he been hurt this season".
  const spells = rows.filter(r =>
    r.status !== "active" && (r.prev_status === null || r.prev_status === "active")).length;

  return c.json({ season, player: player || null, athlete_id: athleteId || null, spells, events: rows });
});


/**
 * Manual injury entry — the path that actually works.
 *
 * ESPN returns 403 to Cloudflare Workers for its entire public JSON host, so
 * the automated feed this layer was built around is unavailable. Everything
 * downstream of the observation still works, so entries arrive here instead
 * and go through the SAME ledger: current status in injury_status, transitions
 * appended to injury_events. A hand-entered injury and a fed one are
 * indistinguishable afterwards except for `source`.
 *
 * POST { admin_key, week?, injuries: [{ player, team, status, position?, detail? }] }
 *
 * `athlete_id` is synthesised as `manual:<team>:<normalised name>` so the same
 * player entered twice updates one row rather than creating a second — the
 * duplicate-identity problem that made a mess of the sign-in, applied to
 * players instead of people.
 */
espnRoute.post("/injuries", async (c) => {
  const denied = await denyUnlessAdmin(c);
  if (denied) return denied;

  const b: any = await c.req.json().catch(() => ({}));
  const season = Number(b?.season) || Number(c.env.CFBD_SEASON);
  const week = b?.week == null ? null : Math.trunc(Number(b.week));
  const list: any[] = Array.isArray(b?.injuries) ? b.injuries : [];
  if (!list.length) {
    return c.json({ error: "injuries must be a non-empty array" }, 400);
  }

  const observations: any[] = [];
  const rejected: string[] = [];
  for (const raw of list.slice(0, 200)) {
    const player = String(raw?.player ?? "").trim();
    const team = String(raw?.team ?? "").trim();
    const status = normalizeInjuryStatus(raw?.status);
    if (!player || !team) { rejected.push(`${player || "(no name)"}: player and team are required`); continue; }
    // An unrecognised status is refused outright rather than defaulted. A
    // typo that silently reads as 'active' is the failure worth preventing.
    if (!status) {
      rejected.push(`${player}: status must be one of ${INJURY_STATUSES.join(", ")}`);
      continue;
    }
    observations.push({
      athlete_id: `manual:${team.toLowerCase()}:${normalizePlayerName(player)}`,
      player, team,
      position: raw?.position ? String(raw.position).trim().toUpperCase() : null,
      status,
      detail: raw?.detail ? String(raw.detail).slice(0, 300) : null,
    });
  }
  if (!observations.length) return c.json({ error: "nothing valid to record", rejected }, 400);

  const ids = observations.map(o => o.athlete_id);
  const marks = ids.map(() => "?").join(",");
  const { results: prevRows } = await c.env.DB.prepare(
    `SELECT athlete_id, status, detail, first_seen FROM injury_status
      WHERE season = ? AND athlete_id IN (${marks})`
  ).bind(season, ...ids).all<any>();

  const diff = diffInjuries((prevRows || []) as any, observations, { week, source: "manual" });
  const now = Math.floor(Date.now() / 1000);

  const stmts: any[] = [];
  for (const e of diff.events) {
    stmts.push(c.env.DB.prepare(
      `INSERT INTO injury_events
         (season, week, athlete_id, player, team, position, status, prev_status, detail, source, observed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(season, e.week, e.athlete_id, e.player, e.team, e.position,
           e.status, e.prev_status, e.detail, e.source, e.observed_at));
  }
  for (const w of diff.writes) {
    stmts.push(c.env.DB.prepare(
      `INSERT OR REPLACE INTO injury_status
         (season, athlete_id, player, team, position, status, detail, source, first_seen, last_seen, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(season, w.obs.athlete_id, w.obs.player, w.obs.team, w.obs.position,
           w.obs.status, w.obs.detail, "manual", w.firstSeen, now, now));
  }
  if (diff.touched.length) {
    const tm = diff.touched.map(() => "?").join(",");
    stmts.push(c.env.DB.prepare(
      `UPDATE injury_status SET last_seen = ?, updated_at = ?
        WHERE season = ? AND athlete_id IN (${tm})`
    ).bind(now, now, season, ...diff.touched));
  }
  // Events before statuses: a crash between them leaves a visible duplicate in
  // the ledger rather than losing a transition permanently.
  for (let i = 0; i < stmts.length; i += 50) await c.env.DB.batch(stmts.slice(i, i + 50));

  return c.json({
    ok: true, season, week,
    recorded: observations.length,
    transitions: diff.events.length,
    unchanged: diff.touched.length,
    rejected,
  });
});


/**
 * A player's transfer history — the sequence, not just the latest move.
 * Matched by normalised name so it works whether the caller has a scouting
 * player id or only a name off a roster.
 */
espnRoute.get("/portal", async (c) => {
  const player = (c.req.query("player") || "").trim();
  const scoutId = (c.req.query("player_id") || "").trim();
  const team = (c.req.query("team") || "").trim();
  const season = Number(c.req.query("season")) || null;

  if (!player && !scoutId && !team) {
    return c.json({ error: "player, player_id or team required" }, 400);
  }

  const binds: any[] = [];
  const where: string[] = [];
  if (scoutId) { where.push("scout_player_id = ?"); binds.push(scoutId); }
  if (player)  { where.push("player_key = ?"); binds.push(matchKey(player)); }
  if (team && !player && !scoutId) { where.push("(destination = ? OR origin = ?)"); binds.push(team, team); }
  if (season)  { where.push("season = ?"); binds.push(season); }

  const { results } = await c.env.DB.prepare(
    `SELECT season, player, position, origin, destination, transfer_date,
            eligibility, stars, rating
       FROM transfer_portal
      WHERE ${where.join(" AND ")}
      ORDER BY season, transfer_date`
  ).bind(...binds).all<any>();

  const rows = (results || []) as any[];
  // The path a player has taken, in order. Two transfers is three schools.
  const schools: string[] = [];
  for (const r of rows) {
    if (!schools.length || schools[schools.length - 1] !== r.origin) schools.push(r.origin);
    if (r.destination && schools[schools.length - 1] !== r.destination) schools.push(r.destination);
  }

  return c.json({
    player: player || null,
    transfers: rows.length,
    schools,
    // Class as the feed reported it. NOT years remaining — that depends on
    // redshirts, the COVID year, JUCO time and waivers, and is a ruling rather
    // than a fact. Printing a number here would be believed and often wrong.
    eligibility: rows.length ? rows[rows.length - 1].eligibility : null,
    moves: rows,
  });
});
