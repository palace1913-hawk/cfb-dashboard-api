import { cfbdFetch, nowSeconds } from "./cfbd";
import { playerMatchKey } from "./espn";

/**
 * Transfer portal history.
 *
 * CFBD's /player/portal is on the free tier — the same key everything else in
 * this app already uses. What it gives that nothing else does is the SEQUENCE:
 * a player's movement between schools across seasons. One transfer is a fact;
 * three transfers in four years is a story, and only multi-season rows tell it.
 *
 * What this deliberately does NOT do is compute eligibility remaining. That is
 * not a data point, it is a ruling — redshirts, the COVID year, JUCO time,
 * medical hardship, and appeals all move it, and schools themselves get it
 * wrong publicly. `eligibility` here stores the CLASS the feed reported and
 * nothing more. A confident wrong number would be worse than an honest gap.
 */

export interface PortalRow {
  season: number;
  playerKey: string;
  player: string;
  firstName: string | null;
  lastName: string | null;
  position: string | null;
  origin: string;
  destination: string | null;
  transferDate: string | null;
  eligibility: string | null;
  rating: number | null;
  stars: number | null;
}

const str = (v: any): string | null => {
  const s = String(v ?? "").trim();
  return s ? s : null;
};
const num = (v: any): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * PURE. Normalise one feed row.
 *
 * Field names are accepted in both camelCase and snake_case because the shape
 * was never observed from here — CFBD needs a key this environment does not
 * have. Anything unrecognised yields null rather than a guess, and a row
 * without a name or an origin is dropped: a transfer FROM nowhere is not a
 * transfer, it is a parse failure wearing a hat.
 */
export function normalizePortalRow(raw: any, season: number): PortalRow | null {
  if (!raw || typeof raw !== "object") return null;

  const first = str(raw.firstName ?? raw.first_name);
  const last = str(raw.lastName ?? raw.last_name);
  const whole = str(raw.player ?? raw.name ?? raw.athlete);
  const player = whole || [first, last].filter(Boolean).join(" ").trim();
  const origin = str(raw.origin ?? raw.origin_team ?? raw.from ?? raw.fromTeam);
  if (!player || !origin) return null;

  return {
    season: num(raw.season ?? raw.year) ?? season,
    playerKey: playerMatchKey(player),
    player,
    firstName: first,
    lastName: last,
    position: str(raw.position ?? raw.pos)?.toUpperCase() ?? null,
    origin,
    // Uncommitted players are the norm early in a window; an empty destination
    // is real information, not missing data.
    destination: str(raw.destination ?? raw.destination_team ?? raw.to ?? raw.toTeam),
    transferDate: str(raw.transferDate ?? raw.transfer_date ?? raw.date),
    eligibility: str(raw.eligibility ?? raw.eligibility_class ?? raw.class),
    rating: num(raw.rating),
    stars: num(raw.stars),
  };
}

/** PURE. Normalise a whole payload, dropping unusable rows. */
export function normalizePortal(payload: any, season: number): PortalRow[] {
  const arr = Array.isArray(payload) ? payload : [];
  const out: PortalRow[] = [];
  const seen = new Set<string>();
  for (const raw of arr) {
    const row = normalizePortalRow(raw, season);
    if (!row) continue;
    // Same player leaving the same school twice in one payload is one transfer.
    const k = `${row.season}|${row.playerKey}|${row.origin.toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(row);
  }
  return out;
}

/**
 * PURE. A player's movement, oldest first, plus the count that people actually
 * mean when they ask "how many times has he transferred".
 */
export function portalHistory(rows: PortalRow[]): {
  transfers: number; schools: string[]; timeline: PortalRow[];
} {
  const timeline = rows.slice().sort((a, b) =>
    (a.season - b.season) || String(a.transferDate || "").localeCompare(String(b.transferDate || "")));
  const schools: string[] = [];
  for (const r of timeline) {
    if (!schools.length) schools.push(r.origin);
    else if (schools[schools.length - 1] !== r.origin) schools.push(r.origin);
    if (r.destination && schools[schools.length - 1] !== r.destination) schools.push(r.destination);
  }
  return { transfers: timeline.length, schools, timeline };
}

/** Fetch and store one season. Never throws — the caller is a shared cron. */
export async function refreshTransferPortal(
  env: Env, season: number,
): Promise<{ fetched: number; stored: number; uncommitted: number; error?: string }> {
  let payload: any;
  try {
    payload = await cfbdFetch<any[]>(env, "/player/portal", { year: season });
  } catch (e: any) {
    console.error("[portal] fetch failed:", e);
    return { fetched: 0, stored: 0, uncommitted: 0, error: String(e?.message || e) };
  }

  const rows = normalizePortal(payload, season);
  const fetched = Array.isArray(payload) ? payload.length : 0;
  if (!rows.length) {
    // Worth logging loudly: a non-empty payload that normalises to nothing
    // means the field names moved, which is the failure this is written to
    // survive but not to hide.
    if (fetched) console.error(`[portal] ${fetched} rows in, 0 usable — field names may have changed`);
    return { fetched, stored: 0, uncommitted: 0 };
  }

  const now = nowSeconds();
  const db = env.DB;
  const stmts = rows.map(r => db.prepare(
    `INSERT OR REPLACE INTO transfer_portal
       (season, player_key, origin, player, first_name, last_name, position,
        destination, transfer_date, eligibility, rating, stars, scout_player_id, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,
             (SELECT scout_player_id FROM transfer_portal
               WHERE season = ? AND player_key = ? AND origin = ?), ?)`
  ).bind(r.season, r.playerKey, r.origin, r.player, r.firstName, r.lastName, r.position,
         r.destination, r.transferDate, r.eligibility, r.rating, r.stars,
         r.season, r.playerKey, r.origin, now));

  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));

  const uncommitted = rows.filter(r => !r.destination).length;
  console.log(`[portal] ${season}: ${rows.length} stored (${uncommitted} uncommitted) from ${fetched} fetched`);
  return { fetched, stored: rows.length, uncommitted };
}

/**
 * Resolve transfer rows to scouting players by name + current team.
 * Only unambiguous matches are linked — a wrong transfer history on a player
 * card is worse than none.
 */
export async function linkPortalToScout(env: Env, season: number): Promise<number> {
  const db = env.DB;
  const { results } = await db.prepare(
    `SELECT p.player_id, p.name, p.team FROM scout_players p WHERE p.season = ?`
  ).bind(season).all<any>();

  const byKey = new Map<string, { id: string; team: string } | null>();
  for (const r of (results || []) as any[]) {
    const k = `${playerMatchKey(r.name)}|${String(r.team || "").toLowerCase()}`;
    // Two players with one name on one team: neither is linkable.
    byKey.set(k, byKey.has(k) ? null : { id: String(r.player_id), team: String(r.team) });
  }

  const { results: portal } = await db.prepare(
    `SELECT season, player_key, origin, destination FROM transfer_portal
      WHERE season = ? AND destination IS NOT NULL AND scout_player_id IS NULL`
  ).bind(season).all<any>();

  const stmts: any[] = [];
  for (const t of (portal || []) as any[]) {
    const hit = byKey.get(`${t.player_key}|${String(t.destination || "").toLowerCase()}`);
    if (!hit) continue;
    stmts.push(db.prepare(
      `UPDATE transfer_portal SET scout_player_id = ?
        WHERE season = ? AND player_key = ? AND origin = ?`
    ).bind(hit.id, t.season, t.player_key, t.origin));
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return stmts.length;
}
