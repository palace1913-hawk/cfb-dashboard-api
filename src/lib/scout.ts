/**
 * Scouting Report — CFBD ingestion + season rollup.
 *
 * Covers all ~138 FBS teams, which is roughly 5x the fantasy pool. That change
 * of scale is the whole design constraint here:
 *
 *   - A Worker invocation has a hard CPU ceiling and a subrequest ceiling.
 *     Nothing in this file may assume it gets to finish. Every exported job
 *     processes a BOUNDED batch, records what it completed in
 *     `scout_ingest_log`, and returns `complete:false` if there is more to do.
 *     The cron calls it again on the next firing and it picks up where it
 *     stopped. A full week of box scores takes 2-3 firings; a cold roster
 *     backfill takes 7-8.
 *
 *   - CFBD quota matters. Every fetch here is a BULK endpoint (one call for
 *     the whole country) except `/roster`, which is per-team by necessity —
 *     see the comment on refreshScoutRosters(). A scope already logged `ok`
 *     is never re-fetched.
 *
 *   - CFBD returning null / [] / a 500 for one team or one week must not kill
 *     the run. Every fetch is wrapped, logged and stepped over.
 *
 * Nothing in this file touches ff_* tables. Scouting is strictly additive:
 * it reads `games`, `poll_ranks` and `team_ratings`, and writes only scout_*.
 */

import { cfbdFetch, CfbdError, nowSeconds } from "./cfbd";
// Imported rather than re-implemented ON PURPOSE. The brief is that a scout
// fpts and a fantasy fpts for the same player must be the same number; the
// only way to guarantee that is one function. If the lib -> routes import
// direction ever becomes a problem, move fantasyPoints() into
// src/lib/scoring.ts and have both sides import it from there — do NOT copy
// the formula.
import { fantasyPoints } from "../routes/fantasy";

// ---------------------------------------------------------------------------
// Tunables. All of these are deliberately conservative: the cost of being too
// small is one extra cron firing; the cost of being too big is a job that can
// never finish and silently never marks itself done.
// ---------------------------------------------------------------------------

/** Matches fantasy.ts DRAFTABLE so the two player universes agree on "skill". */
export const SCOUT_POSITIONS = ["QB", "RB", "FB", "WR", "TE"] as const;

/** The existing code writes D1 in slices of 50. Match it. */
const D1_CHUNK = 50;

/** Teams whose /roster we pull per run. 20 x ~1 subrequest each, plus writes. */
const ROSTER_TEAMS_PER_RUN = 20;

/** Week-stat rows written per run. ~1200 rows = 24 batches. */
const WEEK_ROWS_PER_RUN = 1200;

/** Usage/PPA rows written per run. */
const SEASON_ROWS_PER_RUN = 1500;

/** Season-rollup rows written per run. */
const ROLLUP_ROWS_PER_RUN = 1500;

/** Weeks of schedule strength built per run. */
const SCHED_WEEKS_PER_RUN = 5;

/** Recruiting classes joined for stars/rating (season-4 .. season). */
const RECRUIT_CLASSES = 5;

/**
 * Regular season only, everywhere. `games.season_type` is TEXT NOT NULL in
 * schema.sql with values like 'regular', and CFBD takes the same string as a
 * `seasonType` query param. Postseason is deliberately excluded — see the
 * comment on refreshScoutSchedule() for why, and for the one-line change if
 * bowls are ever wanted.
 */
export const SEASON_TYPE = "regular";

/**
 * team_ratings.system for SP+. Lowercase 'sp', verified against the live
 * database — NOT 'SP+', which matches nothing. The other system present is
 * 'fpi'.
 */
const SP_SYSTEM = "sp";

/**
 * How long a logged scope counts as done before the job redoes it.
 *
 * These have to be set against the cron's firing rate, not against how fast
 * the data changes. Rosters are 138 scopes done 20 at a time, so a full cycle
 * needs 7 firings; expiring them every 6 days when the cron only fires weekly
 * would mean the job never once got through the whole country. 30 days plus
 * the hourly-Tuesday cadence in SCOUT-INGEST-NOTES.md means a full roster
 * cycle completes inside a single Tuesday, once a month.
 *
 * The weekly-moving part of a roster row is `poll_rank`, and that is synced
 * from local `poll_ranks` on EVERY run for free — see syncPollRanks().
 */
const STALE_SEC = {
  roster: 30 * 24 * 3600,
  recruiting: 30 * 24 * 3600,
  week: 0, // 0 = never expires; a played week is final
  usage: 20 * 3600,
  ppa: 20 * 3600,
  sched: 6 * 24 * 3600,
  rollup: 0, // scoped per-week, so a new week is a new scope
};

/**
 * "Boom" thresholds by position, in fantasy points. A boom game is a week that
 * actually won somebody a matchup, so these are set near the 85th percentile
 * of a starter's weekly distribution rather than at a round number.
 * ASSUMPTION, not measured — tune once a season of scout_week_stats exists.
 */
const BOOM: Record<string, number> = { QB: 24, RB: 18, WR: 18, TE: 12, FB: 12 };
const BOOM_DEFAULT = 15;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ScoutJobResult {
  job: string;
  /** true = nothing left to do for this season/scope; cron can move on. */
  complete: boolean;
  processed: number;
  /** CFBD requests actually issued by this run. For quota accounting. */
  cfbdCalls: number;
  /** Scopes skipped because scout_ingest_log already had them done. */
  skipped: number;
  errors: string[];
  detail?: string;
}

function result(job: string): ScoutJobResult {
  return { job, complete: false, processed: 0, cfbdCalls: 0, skipped: 0, errors: [] };
}

interface WeekRow {
  player_id: string;
  name: string;
  team: string;
  opponent: string | null;
  pass_yds: number; pass_td: number; pass_int: number;
  rush_car: number; rush_yds: number; rush_td: number;
  rec: number; rec_yds: number; rec_td: number;
  fum_lost: number;
  fpts: number;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** The repo already exports this from lib/cfbd.ts — use it rather than a second copy. */
const nowSec = nowSeconds;

/** CFBD hands back `null`, `{}` and `{"error":...}` as often as it hands back []. */
function asArray<T = any>(v: any): T[] {
  return Array.isArray(v) ? v : [];
}

/** Same number parser fantasy.ts uses — CFBD stats arrive as strings with commas. */
function num(v: any): number {
  const n = parseFloat(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function nullableNum(v: any): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = parseFloat(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** Name key for joining CFBD datasets that share no id (recruiting, mainly). */
function nameKey(s: any): string {
  return String(s ?? "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, "")
    .replace(/[^a-z]/g, "");
}

function fullName(p: any): string {
  const joined = [p?.firstName, p?.lastName].filter(Boolean).join(" ").trim();
  return joined || String(p?.name || "").trim() || "Unknown";
}

/**
 * The outcome of one CFBD call. `retryable` is the important field: it is what
 * separates "this scope is never going to work, stop spending quota on it"
 * from "CFBD is rate-limiting or having a bad minute, come back later".
 */
interface FetchOutcome {
  rows: any[];
  ok: boolean;
  /** HTTP status when the failure was a CfbdError; null for network/parse errors. */
  status: number | null;
  retryable: boolean;
}

/**
 * One CFBD call, wrapped. Never throws.
 *
 * lib/cfbd.ts throws a `CfbdError` carrying `.status` and `.path`, so failures
 * can be triaged instead of all being treated alike:
 *
 *   404            -> the scope genuinely does not exist at CFBD (a team with
 *                     no roster posted, a week that was never played). NOT
 *                     retryable: retrying burns quota forever on a URL that
 *                     will never return data.
 *   429, 5xx       -> rate limit or CFBD-side fault. Retryable, and it must
 *                     NOT count against the scope's attempt budget — a 429 is
 *                     not the scope's fault.
 *   other 4xx      -> a bad request on our side (wrong param name, bad key).
 *                     Not retryable; retrying just repeats the same mistake.
 *   no status      -> network/parse failure. Retryable.
 */
async function fetchList(
  env: Env, path: string, params: Record<string, string>, r: ScoutJobResult, tag: string,
): Promise<FetchOutcome> {
  r.cfbdCalls++;
  try {
    const rows = await cfbdFetch<any>(env, path, params);
    const arr = asArray(rows);
    if (!arr.length) console.warn(`[scout] ${tag}: ${path} returned nothing for ${JSON.stringify(params)}`);
    return { rows: arr, ok: true, status: 200, retryable: false };
  } catch (e) {
    const status = e instanceof CfbdError ? e.status : null;
    const retryable = status === null || status === 429 || status >= 500;
    const msg = `${path} ${JSON.stringify(params)}: ${String((e as any)?.message || e)}`;
    console.error(`[scout] ${tag}: ${msg}${retryable ? " (retryable)" : " (permanent)"}`);
    r.errors.push(msg);
    return { rows: [], ok: false, status, retryable };
  }
}

/**
 * How many permanent failures a scope gets before the pipeline stops waiting
 * on it. Without this, one dead scope at the head of the queue (a week CFBD
 * 404s forever) blocks every later week behind it, because the driver always
 * picks the EARLIEST unfinished scope.
 */
export const MAX_ATTEMPTS = 3;

/** Attempts recorded so far against a scope that keeps failing permanently. */
async function failureAttempts(
  db: D1Database, season: number, job: string, scope: string,
): Promise<number> {
  const row = await db
    .prepare(`SELECT detail FROM scout_ingest_log WHERE season = ? AND job = ? AND scope = ? AND status = 'error'`)
    .bind(season, job, scope).first<{ detail: string | null }>();
  if (!row) return 0;
  try {
    const d = JSON.parse(row.detail || "{}");
    return Number(d?.attempts) || 0;
  } catch { return 0; }
}

/**
 * Record a failed fetch. A retryable failure is logged but does NOT increment
 * the attempt counter, so a bad afternoon at CFBD can never exhaust a scope's
 * budget. Returns the attempt count so the caller can log how close it is to
 * being abandoned.
 */
async function recordFailure(
  db: D1Database, season: number, job: string, scope: string, out: FetchOutcome, note: string,
): Promise<number> {
  const attempts = out.retryable ? await failureAttempts(db, season, job, scope)
                                 : (await failureAttempts(db, season, job, scope)) + 1;
  await markScope(db, season, job, scope, "error", JSON.stringify({
    attempts, status: out.status, retryable: out.retryable, note,
  }));
  if (!out.retryable && attempts >= MAX_ATTEMPTS) {
    console.error(`[scout] ${job}/${scope}: abandoned after ${attempts} permanent failures (${note})`);
  }
  return attempts;
}

/**
 * Scopes the pipeline should stop offering: permanently failed MAX_ATTEMPTS
 * times. Callers union this with doneScopes() so a dead scope is skipped
 * rather than retried forever — and, critically, so it does not wedge every
 * later scope behind it.
 */
export async function abandonedScopes(
  db: D1Database, season: number, job: string,
): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const { results } = await db
      .prepare(`SELECT scope, detail FROM scout_ingest_log WHERE season = ? AND job = ? AND status = 'error'`)
      .bind(season, job).all<{ scope: string; detail: string | null }>();
    for (const row of results || []) {
      try {
        const d = JSON.parse(row.detail || "{}");
        if (d?.retryable === false && (Number(d?.attempts) || 0) >= MAX_ATTEMPTS) out.add(String(row.scope));
      } catch { /* pre-JSON detail from an older run — treat as retryable */ }
    }
  } catch (e) {
    console.error(`[scout] could not read abandoned scopes for ${job}:`, e);
  }
  return out;
}

/**
 * Chunked D1 writes, 50 at a time, matching the existing code. A failed chunk
 * is logged and stepped over rather than thrown — but it is counted, and the
 * caller must NOT mark a scope done when `failed > 0`, or the failed rows
 * would never be retried.
 */
async function writeChunked(
  db: D1Database, stmts: D1PreparedStatement[], tag: string,
): Promise<{ written: number; failed: number }> {
  let written = 0, failed = 0;
  for (let i = 0; i < stmts.length; i += D1_CHUNK) {
    const slice = stmts.slice(i, i + D1_CHUNK);
    try {
      await db.batch(slice);
      written += slice.length;
    } catch (e) {
      failed += slice.length;
      console.error(`[scout] ${tag}: batch rows ${i}-${i + slice.length} failed:`, e);
    }
  }
  return { written, failed };
}

// ---------------------------------------------------------------------------
// scout_ingest_log — the resumability spine
// ---------------------------------------------------------------------------

/**
 * Scopes already finished for a job. `maxAgeSec: 0` means done-is-done
 * forever (a played week never changes); anything else expires so the job
 * re-runs on its cadence.
 */
async function doneScopes(
  db: D1Database, season: number, job: string, maxAgeSec: number,
): Promise<Set<string>> {
  try {
    const { results } = await db
      .prepare(`SELECT scope, done_at FROM scout_ingest_log WHERE season = ? AND job = ? AND status = 'ok'`)
      .bind(season, job).all<{ scope: string; done_at: number }>();
    const cutoff = maxAgeSec > 0 ? nowSec() - maxAgeSec : -1;
    const out = new Set<string>();
    for (const row of results || []) {
      if (cutoff < 0 || Number(row.done_at) >= cutoff) out.add(String(row.scope));
    }
    return out;
  } catch (e) {
    // A missing scout_ingest_log means the schema hasn't been applied. Better
    // to do nothing than to burn a full CFBD backfill with no way to record it.
    console.error(`[scout] scout_ingest_log unreadable (schema applied?):`, e);
    throw e;
  }
}

async function markScope(
  db: D1Database, season: number, job: string, scope: string,
  status: "ok" | "partial" | "error", detail?: string,
): Promise<void> {
  try {
    await db.prepare(
      `INSERT INTO scout_ingest_log (season, job, scope, done_at, status, detail)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(season, job, scope) DO UPDATE SET
         done_at = excluded.done_at, status = excluded.status, detail = excluded.detail`
    ).bind(season, job, scope, nowSec(), status, detail ?? null).run();
  } catch (e) {
    console.error(`[scout] failed to log ${job}/${scope}:`, e);
  }
}

/** The partial-progress cursor for a scope, if the last run stopped mid-way. */
async function readCursor(
  db: D1Database, season: number, job: string, scope: string,
): Promise<{ status: string; cursor: string | null; written: number }> {
  const row = await db
    .prepare(`SELECT status, detail FROM scout_ingest_log WHERE season = ? AND job = ? AND scope = ?`)
    .bind(season, job, scope).first<{ status: string; detail: string | null }>();
  if (!row) return { status: "none", cursor: null, written: 0 };
  let cursor: string | null = null, written = 0;
  try {
    const d = row.detail ? JSON.parse(row.detail) : null;
    if (d && typeof d === "object") {
      cursor = d.cursor != null ? String(d.cursor) : null;
      written = Number(d.written) || 0;
    }
  } catch { /* detail is free text from an older run — just start over */ }
  return { status: String(row.status || ""), cursor, written };
}

// ===========================================================================
// 1. ROSTERS  (+ conference, AP rank, recruiting stars)
// ===========================================================================

/**
 * Rosters for every FBS team, plus the recruiting join.
 *
 * ENDPOINT CHOICE — /roster is called PER TEAM, which is the one place in this
 * file that fans out. Reasons:
 *   1. `/roster?year=` with no team is documented as legal and would be one
 *      call, but it returns every player on every team in the classification
 *      — order 40k records, several MB of JSON. Parsing that in a Worker is a
 *      memory and CPU gamble I can't test, and if it OOMs there is no partial
 *      result to keep. Per-team is 138 small calls that resume cleanly.
 *   2. Per-team `/roster?team=&year=` is the only shape confirmed against this
 *      codebase (fantasy.ts refreshFantasyPool uses exactly it), so it is the
 *      shape I know parses.
 * If quota ever gets tight, the bulk form is the optimisation to test first —
 * flagged in SCOUT-INGEST-NOTES.md.
 *
 * Everything else this job needs is bulk or local:
 *   /teams/fbs?year=      1 call, gives the team list AND the conference
 *   /recruiting/players   1 call per recruiting class, national
 *   poll_ranks            local D1, already refreshed by the daily cron
 *
 * Phased and resumable: each run does up to ROSTER_TEAMS_PER_RUN teams; once
 * every team is logged, subsequent runs move on to one recruiting class each.
 */
export async function refreshScoutRosters(env: Env, season: number): Promise<ScoutJobResult> {
  const r = result("roster");
  const db = env.DB;

  // --- team list ----------------------------------------------------------
  // The list itself is cached in the __teams__ log row's `detail` as JSON, so
  // the 6-11 firings it takes to cycle all 138 rosters cost ONE /teams/fbs
  // call between them instead of one each. It refreshes on the same 30-day
  // clock as the rosters, which is fine: conference realignment does not
  // happen mid-season.
  const teamsScope = "__teams__";
  const rosterDone = await doneScopes(db, season, "roster", STALE_SEC.roster);

  let teams: Array<{ school: string; conference: string | null }> = [];
  if (rosterDone.has(teamsScope)) {
    const cached = await db
      .prepare(`SELECT detail FROM scout_ingest_log WHERE season = ? AND job = 'roster' AND scope = ?`)
      .bind(season, teamsScope).first<{ detail: string | null }>();
    try {
      const parsed = JSON.parse(cached?.detail || "[]");
      if (Array.isArray(parsed) && parsed.length) teams = parsed;
    } catch { /* fall through to a fresh fetch */ }
  }

  if (!teams.length) {
    const fbs = await fetchList(env, "/teams/fbs", { year: String(season) }, r, "roster");
    teams = fbs.rows
      .map(t => ({
        school: String(t?.school ?? t?.team ?? "").trim(),
        conference: t?.conference != null ? String(t.conference) : null,
      }))
      .filter(t => t.school);
    if (!teams.length) {
      // No team list means no work is possible. Don't mark anything done.
      r.errors.push("/teams/fbs returned no teams");
      r.detail = "no team list";
      return r;
    }
    await markScope(db, season, "roster", teamsScope, "ok", JSON.stringify(teams));
  } else {
    r.skipped++;
  }

  // --- AP ranks from local D1 (no CFBD call) ------------------------------
  // poll_ranks is refreshed by the existing daily cron; re-fetching rankings
  // here would be a wasted call. This runs on EVERY firing, not just when a
  // roster scope has aged out, because the rank is the one column on
  // scout_players that moves every week.
  const rankByTeam = await syncPollRanks(db, season);

  // --- rosters, bounded batch --------------------------------------------
  // A team abandoned after MAX_ATTEMPTS permanent failures stops being
  // offered, so one dead team can't consume a slot in every future batch.
  const rosterDead = await abandonedScopes(db, season, "roster");
  const pending = teams.filter(t => !rosterDone.has(t.school) && !rosterDead.has(t.school));
  r.skipped = teams.length - pending.length;

  if (pending.length) {
    const batch = pending.slice(0, ROSTER_TEAMS_PER_RUN);
    const ts = nowSec();

    for (const t of batch) {
      const out = await fetchList(
        env, "/roster", { team: t.school, year: String(season) }, r, `roster:${t.school}`,
      );
      if (!out.ok) {
        // 404 = this team has no roster at CFBD and never will for this
        // season; after MAX_ATTEMPTS it is abandoned and stops being offered.
        // 429/5xx = come back next firing, no attempt consumed.
        await recordFailure(db, season, "roster", t.school, out, "roster fetch failed");
        continue;
      }
      if (!out.rows.length) {
        // A 200 with an empty body is not an error (a team CFBD hasn't loaded
        // yet), but do NOT mark it done — retry it on the next firing.
        await markScope(db, season, "roster", t.school, "error",
          JSON.stringify({ attempts: 0, retryable: true, note: "empty roster response" }));
        continue;
      }

      const stmts: D1PreparedStatement[] = [];
      for (const p of out.rows) {
        const pos = String(p?.position || "").toUpperCase();
        if (!(SCOUT_POSITIONS as readonly string[]).includes(pos)) continue;
        const id = String(p?.id ?? "");
        if (!id) continue;
        stmts.push(db.prepare(
          `INSERT INTO scout_players
             (season, player_id, name, team, conference, position, jersey, class_year,
              height, weight, poll_rank, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(season, player_id) DO UPDATE SET
             name=excluded.name, team=excluded.team, conference=excluded.conference,
             position=excluded.position, jersey=excluded.jersey,
             class_year=excluded.class_year, height=excluded.height,
             weight=excluded.weight, poll_rank=excluded.poll_rank,
             updated_at=excluded.updated_at`
          // NOTE: stars / recruit_rating are deliberately NOT in the upsert
          // list — the recruiting phase writes them, and re-running rosters
          // must not blank them back out.
        ).bind(
          season, id, fullName(p), t.school, t.conference, pos,
          p?.jersey != null ? String(p.jersey) : null,
          p?.year != null ? String(p.year) : null,
          nullableNum(p?.height), nullableNum(p?.weight),
          rankByTeam.get(t.school) ?? null, ts,
        ));
      }

      const { written, failed } = await writeChunked(db, stmts, `roster:${t.school}`);
      r.processed += written;
      await markScope(
        db, season, "roster", t.school,
        failed ? "error" : "ok",
        failed ? `${written} written, ${failed} failed` : `${written} skill players`,
      );
    }

    const left = pending.length - batch.length;
    r.detail = `rosters: ${batch.length} teams this run, ${left} still pending`;
    console.log(`[scout] ${r.detail}`);
    return r; // complete stays false — recruiting waits until rosters are in
  }

  // --- recruiting phase (bulk, 1 call per class) --------------------------
  const recruitOut = await ingestRecruitingClass(env, season, r);
  r.complete = recruitOut;
  r.detail = recruitOut
    ? `rosters complete (${teams.length} teams), recruiting complete`
    : `rosters complete (${teams.length} teams), recruiting in progress`;
  console.log(`[scout] ${r.detail}`);
  return r;
}

/**
 * Push the current AP Top 25 onto scout_players.poll_rank. Zero CFBD calls —
 * `poll_ranks` is already kept current by the existing daily cron.
 *
 * Rosters only re-ingest monthly (see STALE_SEC), but the poll moves weekly,
 * so this runs on every roster firing: 26 statements, one batch, negligible.
 * Returns the rank map so the roster upsert below can stamp new rows too.
 */
async function syncPollRanks(db: D1Database, season: number): Promise<Map<string, number>> {
  const rankByTeam = new Map<string, number>();
  try {
    const { results } = await db.prepare(
      `SELECT school, rank FROM poll_ranks
        WHERE season = ? AND poll = 'AP Top 25'
          AND week = (SELECT MAX(week) FROM poll_ranks WHERE season = ? AND poll = 'AP Top 25')`
    ).bind(season, season).all<{ school: string; rank: number }>();
    for (const row of results || []) {
      if (row?.school != null && row?.rank != null) rankByTeam.set(String(row.school), Number(row.rank));
    }
  } catch (e) {
    console.warn(`[scout] roster: poll_ranks unavailable, poll_rank left as-is:`, e);
    return rankByTeam;
  }
  if (!rankByTeam.size) return rankByTeam;

  const ts = nowSec();
  const stmts: D1PreparedStatement[] = [
    // Clear first: a team that dropped out of the poll must go back to NULL,
    // which the per-team UPDATEs below can't express.
    db.prepare(`UPDATE scout_players SET poll_rank = NULL WHERE season = ? AND poll_rank IS NOT NULL`)
      .bind(season),
  ];
  for (const [team, rank] of rankByTeam) {
    stmts.push(db.prepare(
      `UPDATE scout_players SET poll_rank = ?, updated_at = ? WHERE season = ? AND team = ?`
    ).bind(rank, ts, season, team));
  }
  await writeChunked(db, stmts, "roster:poll_rank");
  return rankByTeam;
}

/**
 * One recruiting class per run. Returns true when all classes are joined.
 *
 * ENDPOINT CHOICE — /recruiting/players?year= with no team filter: one
 * national call per class instead of 138 per-team calls. (routes/fantasyScout.ts
 * calls the same endpoint the other way, `{ team }` with no year, because it
 * enriches one team at a time. Scouting wants the whole country, so it pivots
 * the query the other way round.)
 *
 * JOIN KEY — `athleteId`, primarily. fantasyScout.ts's enrichTeam() keys
 * recruiting records on `rc.athleteId` and skips records without one, which is
 * good evidence the field exists and is the intended link to a roster player.
 * That is an exact join, so it is tried first.
 *
 * CFBD does not populate `athleteId` on every recruit, though, so records
 * without one fall back to normalised name + position, and that fallback
 * accepts only UNAMBIGUOUS matches (exactly one scout_player with that
 * name+position in all of FBS). Ambiguous names are dropped rather than
 * guessed at, so stars/recruit_rating are sparse by design. Both match counts
 * are logged per class so the split is visible.
 */
async function ingestRecruitingClass(env: Env, season: number, r: ScoutJobResult): Promise<boolean> {
  const db = env.DB;
  const classes: number[] = [];
  for (let y = season; y > season - RECRUIT_CLASSES; y--) classes.push(y);

  const done = await doneScopes(db, season, "recruiting", STALE_SEC.recruiting);
  const dead = await abandonedScopes(db, season, "recruiting");
  const next = classes.find(y => !done.has(String(y)) && !dead.has(String(y)));
  if (next === undefined) return true;

  const out = await fetchList(
    env, "/recruiting/players", { year: String(next), classification: "HighSchool" }, r, `recruiting:${next}`,
  );
  if (!out.ok) {
    // A permanent failure here most likely means the national (no-team) form
    // of this endpoint isn't supported — see the checklist in the notes.
    await recordFailure(db, season, "recruiting", String(next), out, "recruiting fetch failed");
    return false;
  }
  if (!out.rows.length) {
    await markScope(db, season, "recruiting", String(next), "error",
      JSON.stringify({ attempts: 0, retryable: true, note: "empty response" }));
    return false;
  }

  // Two indexes over this season's scout players: exact id, and name+position
  // with ambiguous keys nulled out.
  const byId = new Set<string>();
  const byName = new Map<string, string | null>(); // key -> player_id, or null if ambiguous
  const { results: players } = await db
    .prepare(`SELECT player_id, name, position FROM scout_players WHERE season = ?`)
    .bind(season).all<{ player_id: string; name: string; position: string }>();
  for (const p of players || []) {
    byId.add(String(p.player_id));
    const k = `${nameKey(p.name)}|${String(p.position || "").toUpperCase()}`;
    byName.set(k, byName.has(k) ? null : String(p.player_id));
  }

  const ts = nowSec();
  const stmts: D1PreparedStatement[] = [];
  let viaId = 0, viaName = 0, ambiguous = 0;
  for (const rec of out.rows) {
    const stars = nullableNum(rec?.stars);
    const rating = nullableNum(rec?.rating);
    if (stars === null && rating === null) continue;

    let pid: string | null = null;

    // 1. exact athlete id, when CFBD supplies one that we actually roster
    const athleteId = rec?.athleteId != null ? String(rec.athleteId) : "";
    if (athleteId && byId.has(athleteId)) { pid = athleteId; viaId++; }

    // 2. fallback: normalised name + position, unambiguous only
    if (!pid) {
      // CFBD recruiting positions are finer-grained than roster positions
      // ("Pro-Style Quarterback", "Athlete"), so normalise the common ones.
      const norm = normaliseRecruitPosition(String(rec?.position || "").toUpperCase());
      if (!norm) continue;
      const k = `${nameKey(rec?.name ?? [rec?.firstName, rec?.lastName].filter(Boolean).join(" "))}|${norm}`;
      const hit = byName.get(k);
      if (hit === undefined) continue;
      if (hit === null) { ambiguous++; continue; }
      pid = hit; viaName++;
    }

    stmts.push(db.prepare(
      `UPDATE scout_players SET stars = COALESCE(?, stars),
              recruit_rating = COALESCE(?, recruit_rating), updated_at = ?
        WHERE season = ? AND player_id = ?`
    ).bind(stars, rating, ts, season, pid));
  }

  const { written, failed } = await writeChunked(db, stmts, `recruiting:${next}`);
  r.processed += written;
  await markScope(
    db, season, "recruiting", String(next), failed ? "error" : "ok",
    `${written} matched of ${out.rows.length} recruits (${viaId} by athleteId, ${viaName} by name), ${ambiguous} ambiguous`,
  );
  console.log(`[scout] recruiting ${next}: matched ${written} (${viaId} id / ${viaName} name), ambiguous ${ambiguous}`);
  return false; // more classes to go, or at least one more firing to confirm
}

function normaliseRecruitPosition(pos: string): string | null {
  const p = pos.toUpperCase();
  if (p.includes("QUARTERBACK") || p === "QB") return "QB";
  if (p.includes("FULLBACK") || p === "FB") return "FB";
  if (p.includes("RUNNING BACK") || p.includes("ALL-PURPOSE") || p === "RB") return "RB";
  if (p.includes("RECEIVER") || p === "WR") return "WR";
  if (p.includes("TIGHT END") || p === "TE") return "TE";
  return null;
}

// ===========================================================================
// 2. WEEKLY BOX SCORES
// ===========================================================================

/**
 * /games/players is stat-type-major and one athlete appears once per
 * (category, type). Pivot on athlete id.
 *
 * This is a near-copy of fantasy.ts pivotPlayerStats(), extended in two ways
 * the scouting tables need and the fantasy tables don't:
 *   - rushing CAR (carries), for scout_week_stats.rush_car
 *   - the opponent, taken from the other entry in the same game's `teams`
 *     array — free, versus a second CFBD call to look up the schedule.
 * fpts comes from the shared fantasyPoints(), so the two features can never
 * disagree on a player's score.
 */
export function pivotScoutWeek(games: any[]): WeekRow[] {
  const byPlayer = new Map<string, WeekRow>();
  for (const g of asArray(games)) {
    const teams = asArray(g?.teams);
    const teamNames = teams.map(t => String(t?.team ?? "")).filter(Boolean);
    for (const t of teams) {
      const team = String(t?.team ?? "");
      const opponent = teamNames.find(n => n && n !== team) ?? null;
      for (const cat of asArray(t?.categories)) {
        const c = String(cat?.name || "").toLowerCase();
        for (const ty of asArray(cat?.types)) {
          const k = String(ty?.name || "").toUpperCase();
          for (const a of asArray(ty?.athletes)) {
            const id = String(a?.id ?? "");
            if (!id) continue;
            let row = byPlayer.get(id);
            if (!row) {
              row = {
                player_id: id, name: String(a?.name || ""), team, opponent,
                pass_yds: 0, pass_td: 0, pass_int: 0,
                rush_car: 0, rush_yds: 0, rush_td: 0,
                rec: 0, rec_yds: 0, rec_td: 0, fum_lost: 0, fpts: 0,
              };
              byPlayer.set(id, row);
            }
            const n = num(a?.stat);
            if (c === "passing") {
              if (k === "YDS") row.pass_yds = n;
              else if (k === "TD") row.pass_td = n;
              else if (k === "INT") row.pass_int = n;
            } else if (c === "rushing") {
              if (k === "YDS") row.rush_yds = n;
              else if (k === "TD") row.rush_td = n;
              else if (k === "CAR") row.rush_car = n;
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
  for (const row of out) row.fpts = fantasyPoints(row);
  return out;
}

/**
 * One week of box scores into scout_week_stats.
 *
 * ENDPOINT CHOICE — /games/players?year=&week= : ONE call returns every
 * player line for every game that week. The per-team alternative
 * (/games/players?team=) would be ~65 calls for the same data. This is also
 * the endpoint the fantasy scorer already uses, so the payload shape is
 * confirmed rather than assumed.
 *
 * The CFBD call is cheap; the D1 write is not. ~2000 kept rows per week is
 * 40 batches, and that is what has to be bounded. So each run:
 *   1. re-fetches the week (1 call — cheap, and avoids caching MBs of JSON),
 *   2. sorts deterministically by player_id,
 *   3. resumes from the cursor in scout_ingest_log,
 *   4. writes up to WEEK_ROWS_PER_RUN rows and re-saves the cursor.
 * Two or three firings finish a week. A week already logged 'ok' costs zero
 * CFBD calls — it returns before the fetch.
 */
export async function refreshScoutWeek(
  env: Env, season: number, week: number, opts: { force?: boolean } = {},
): Promise<ScoutJobResult> {
  const r = result("week");
  const db = env.DB;
  const scope = String(week);

  const done = await doneScopes(db, season, "week", STALE_SEC.week);
  if (done.has(scope)) {
    r.complete = true; r.skipped = 1;
    r.detail = `week ${week} already ingested`;
    return r;
  }

  // Week stats are only stored for players we know, so rosters must exist
  // first — otherwise every row would be an orphan the read API can't join.
  const known = await db
    .prepare(`SELECT player_id FROM scout_players WHERE season = ?`)
    .bind(season).all<{ player_id: string }>();
  const knownIds = new Set((known.results || []).map(p => String(p.player_id)));
  if (!knownIds.size) {
    r.errors.push("scout_players is empty — run refreshScoutRosters first");
    r.detail = "no roster";
    console.warn(`[scout] week ${week}: ${r.detail}`);
    return r;
  }

  const out = await fetchList(
    env, "/games/players", { year: String(season), week: String(week), seasonType: SEASON_TYPE },
    r, `week:${week}`,
  );
  if (!out.ok) {
    // Triaged rather than treated as one kind of failure: a permanent error
    // (404, or a rejected param) counts against this week's attempt budget so
    // the driver eventually steps over it instead of wedging every later week
    // behind it. A 429/5xx costs nothing and is simply retried.
    const attempts = await recordFailure(db, season, "week", scope, out, "games/players fetch failed");
    r.detail = `week ${week}: fetch failed (${out.retryable ? "retryable" : `permanent, attempt ${attempts}/${MAX_ATTEMPTS}`})`;
    return r;
  }
  if (!out.rows.length) {
    // A 200 with nothing in it: week not played yet, or CFBD hasn't published.
    // Not an error worth marking done, and not worth aborting the cron over.
    r.detail = `week ${week}: no games returned`;
    console.warn(`[scout] ${r.detail}`);
    return r;
  }

  const all = pivotScoutWeek(out.rows)
    .filter(row => knownIds.has(row.player_id))
    .sort((a, b) => (a.player_id < b.player_id ? -1 : a.player_id > b.player_id ? 1 : 0));

  if (!all.length) {
    r.detail = `week ${week}: no rows matched the roster`;
    console.warn(`[scout] ${r.detail}`);
    return r;
  }

  const prev = await readCursor(db, season, "week", scope);
  const start = prev.cursor ? all.findIndex(row => row.player_id > prev.cursor!) : 0;
  const from = start < 0 ? all.length : start;
  const slice = all.slice(from, from + WEEK_ROWS_PER_RUN);

  const ts = nowSec();
  const stmts = slice.map(row => db.prepare(
    `INSERT INTO scout_week_stats
       (season, week, player_id, team, opponent, pass_yds, pass_td, pass_int,
        rush_car, rush_yds, rush_td, rec, rec_yds, rec_td, fum_lost, fpts, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(season, week, player_id) DO UPDATE SET
       team=excluded.team, opponent=excluded.opponent,
       pass_yds=excluded.pass_yds, pass_td=excluded.pass_td, pass_int=excluded.pass_int,
       rush_car=excluded.rush_car, rush_yds=excluded.rush_yds, rush_td=excluded.rush_td,
       rec=excluded.rec, rec_yds=excluded.rec_yds, rec_td=excluded.rec_td,
       fum_lost=excluded.fum_lost, fpts=excluded.fpts, updated_at=excluded.updated_at`
    // usage / ppa are intentionally absent: refreshScoutUsageAndPpa owns those
    // columns and re-running a week must not blank them.
  ).bind(
    season, week, row.player_id, row.team, row.opponent,
    row.pass_yds, row.pass_td, row.pass_int,
    row.rush_car, row.rush_yds, row.rush_td,
    row.rec, row.rec_yds, row.rec_td, row.fum_lost, row.fpts, ts,
  ));

  const { written, failed } = await writeChunked(db, stmts, `week:${week}`);
  r.processed = written;
  const total = prev.written + written;
  const wroteEverything = from + slice.length >= all.length && failed === 0;

  // A `week` scope logged 'ok' is NEVER re-fetched (STALE_SEC.week = 0), so
  // marking one done while games are still in progress would freeze a half-
  // played week forever. Rows are still written — a partially-scored week is
  // useful to look at — but the scope stays 'partial' until every game in it
  // is final. If `games` has no rows for the week at all we can't tell, so we
  // treat it as unfinished and let the next firing decide.
  // `force` closes out a week whose games will never flip to completed=1 —
  // a cancellation, or a stale row the scoreboard cron stopped updating. The
  // driver only passes it three days after the week's last kickoff.
  let pending = 1;
  if (opts.force) {
    pending = 0;
    console.warn(`[scout] week ${week}: forced complete without waiting for unfinished games`);
  } else {
    try {
      const row = await db
        .prepare(`SELECT COUNT(*) c FROM games WHERE season = ? AND week = ? AND completed = 0`)
        .bind(season, week).first<{ c: number }>();
      const any = await db
        .prepare(`SELECT COUNT(*) c FROM games WHERE season = ? AND week = ?`)
        .bind(season, week).first<{ c: number }>();
      // No rows for the week at all means we can't tell — stay unfinished.
      pending = (any?.c ?? 0) === 0 ? 1 : (row?.c ?? 1);
    } catch (e) {
      console.warn(`[scout] week ${week}: could not check game completion, staying 'partial':`, e);
    }
  }
  const finished = wroteEverything && pending === 0;

  // Finishing a pass over a week that ISN'T final resets the cursor: games
  // that go final later add players scattered all through the id-space, most
  // of them BEFORE wherever the cursor stopped, so the next firing has to
  // start a fresh full pass. The upsert is idempotent, so re-walking is free
  // apart from the writes.
  const restart = wroteEverything && !finished;
  await markScope(
    db, season, "week", scope, finished ? "ok" : "partial",
    JSON.stringify({
      cursor: restart ? null : (slice.length ? slice[slice.length - 1].player_id : prev.cursor),
      written: restart ? 0 : total, total: all.length, failed, pendingGames: pending,
    }),
  );

  r.complete = finished;
  r.detail = `week ${week}: ${total}/${all.length} rows` +
    (failed ? `, ${failed} failed` : "") +
    (wroteEverything && pending > 0 ? `, ${pending} games still in progress` : "");
  console.log(`[scout] ${r.detail}${finished ? " (complete)" : " (resuming next run)"}`);
  return r;
}

// ===========================================================================
// 3. USAGE + PPA
// ===========================================================================

export interface MetricSpec {
  job: string;
  path: string;
  params: Record<string, string>;
  column: "usage" | "ppa";
  pick: (row: any) => number | null;
}

/**
 * Season-to-date usage. CFBD has no per-week usage endpoint, so this column
 * is a snapshot by necessity, not by choice.
 *
 * CFBD: { season, id, name, position, team, conference,
 *         usage: { overall, pass, rush, firstDown, ... } }
 */
export const USAGE_METRIC = (season: number): MetricSpec => ({
  job: "usage",
  path: "/player/usage",
  params: { year: String(season), excludeGarbageTime: "false" },
  column: "usage",
  pick: (row: any) => nullableNum(row?.usage?.overall ?? row?.usage),
});

/**
 * PER-WEEK PPA. This is a spec object rather than a literal inside the
 * function so a test can assert the endpoint and the week parameter without a
 * live database — swapping it back to /ppa/players/season silently reverts the
 * column to a season-to-date average, which is exactly the kind of regression
 * that looks like nothing until a trend quietly stops moving.
 *
 * CFBD: { season, week, id, name, position, team, opponent,
 *         averagePPA: { all, pass, rush } }
 */
export const PPA_METRIC = (season: number, week: number): MetricSpec => ({
  job: "ppa",
  path: "/ppa/players/games",
  params: { year: String(season), week: String(week), excludeGarbageTime: "false" },
  column: "ppa",
  pick: (row: any) => nullableNum(row?.averagePPA?.all ?? row?.averagePPA ?? row?.ppa),
});

/**
 * Usage and PPA.
 *
 * ENDPOINT CHOICE — /player/usage?year= with NO team filter (one national call
 * instead of 138), and /ppa/players/games?year=&week=, one call per week.
 *
 * THE TWO COLUMNS NO LONGER SHARE A BASIS, and that is deliberate:
 *
 *   ppa   — genuinely per-week. This used to come from /ppa/players/season,
 *           a running season average stamped onto the latest week, which made
 *           ppg-style trends real but SMOOTHED: a spike showed up a week or
 *           two late, if at all. /ppa/players/games returns that week's games
 *           only, for one call, which is what the column always meant.
 *
 *   usage — still a season-to-date snapshot, because CFBD has no per-week
 *           usage endpoint at all. usage_last3 vs usage_prior3 therefore
 *           compares snapshot to snapshot and still lags. STAT_BASIS in
 *           routes/scout.ts ships this distinction to the front-end so a page
 *           can label each correctly instead of hardcoding the caveat.
 *
 * Resumable: usage and ppa are separate scopes and each run does at most ONE
 * of them, so a firing is at most one bulk call plus a bounded write.
 */
export async function refreshScoutUsageAndPpa(env: Env, season: number): Promise<ScoutJobResult> {
  const r = result("usage+ppa");
  const db = env.DB;

  // Snapshots attach to the most recent week that actually has box scores.
  const latest = await db
    .prepare(`SELECT MAX(week) w FROM scout_week_stats WHERE season = ?`)
    .bind(season).first<{ w: number | null }>();
  const week = latest?.w != null ? Number(latest.w) : null;
  if (week == null) {
    r.complete = true;
    r.detail = "no scored weeks yet — nothing to attach usage/ppa to";
    return r;
  }
  const scope = `w${week}`;

  // A scope abandoned after MAX_ATTEMPTS permanent failures counts as
  // "settled" here, not as "still to do". Otherwise a dead usage endpoint
  // would leave this job permanently incomplete and the season rollup — which
  // runs only after this returns complete — would never run at all.
  const usageDone = await doneScopes(db, season, "usage", STALE_SEC.usage);
  const ppaDone = await doneScopes(db, season, "ppa", STALE_SEC.ppa);
  const usageDead = await abandonedScopes(db, season, "usage");
  const ppaDead = await abandonedScopes(db, season, "ppa");

  if (!usageDone.has(scope) && !usageDead.has(scope)) {
    await ingestSeasonMetric(env, season, week, r, USAGE_METRIC(season));
    r.detail = `usage snapshot -> week ${week}`;
    return r;
  }

  if (!ppaDone.has(scope) && !ppaDead.has(scope)) {
    await ingestSeasonMetric(env, season, week, r, PPA_METRIC(season, week));
    r.detail = `per-game ppa -> week ${week}`;
    return r;
  }

  r.complete = true;
  r.skipped = 2;
  const abandoned = [usageDead.has(scope) ? "usage" : null, ppaDead.has(scope) ? "ppa" : null].filter(Boolean);
  r.detail = abandoned.length
    ? `week ${week}: proceeding without ${abandoned.join(" and ")} (abandoned after repeated permanent failures)`
    : `usage and ppa already snapshotted for week ${week}`;
  if (abandoned.length) console.warn(`[scout] ${r.detail}`);
  return r;
}

async function ingestSeasonMetric(
  env: Env, season: number, week: number, r: ScoutJobResult,
  spec: {
    job: string;
    path: string;
    params: Record<string, string>;
    column: "usage" | "ppa";
    pick: (row: any) => number | null;
  },
): Promise<void> {
  const db = env.DB;
  const scope = `w${week}`;
  const out = await fetchList(env, spec.path, spec.params, r, `${spec.job}:${scope}`);
  if (!out.ok) {
    await recordFailure(db, season, spec.job, scope, out, `${spec.path} fetch failed`);
    return;
  }
  if (!out.rows.length) {
    await markScope(db, season, spec.job, scope, "error",
      JSON.stringify({ attempts: 0, retryable: true, note: "empty response" }));
    return;
  }

  const prev = await readCursor(db, season, spec.job, scope);
  const vals = out.rows
    .map(row => ({ id: String(row?.id ?? row?.athleteId ?? ""), v: spec.pick(row) }))
    .filter(x => x.id && x.v !== null)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const start = prev.cursor ? vals.findIndex(x => x.id > prev.cursor!) : 0;
  const from = start < 0 ? vals.length : start;
  const slice = vals.slice(from, from + SEASON_ROWS_PER_RUN);

  const ts = nowSec();
  // UPDATE, never INSERT: a player who did not record a box-score line this
  // week should not gain a phantom scout_week_stats row just because CFBD has
  // a season usage figure for him.
  const stmts = slice.map(x => db.prepare(
    `UPDATE scout_week_stats SET ${spec.column} = ?, updated_at = ?
      WHERE season = ? AND week = ? AND player_id = ?`
  ).bind(x.v, ts, season, week, x.id));

  const { written, failed } = await writeChunked(db, stmts, `${spec.job}:${scope}`);
  r.processed += written;
  const total = prev.written + written;
  const finished = from + slice.length >= vals.length && failed === 0;

  await markScope(
    db, season, spec.job, scope, finished ? "ok" : "partial",
    JSON.stringify({
      cursor: slice.length ? slice[slice.length - 1].id : prev.cursor,
      written: total, total: vals.length, failed,
    }),
  );
  console.log(`[scout] ${spec.job} week ${week}: ${total}/${vals.length}${finished ? " (complete)" : " (resuming)"}`);
}

// ===========================================================================
// 4. SCHEDULE STRENGTH
// ===========================================================================

/**
 * Upcoming opponent difficulty, one row per team per week.
 *
 * ENDPOINT CHOICE — NONE. Zero CFBD calls. Both inputs are already in D1:
 *   - `games` is refreshed by the existing scoreboard/teams crons
 *   - `team_ratings` is refreshed by the daily cron (`refreshRatings`)
 * Re-fetching /games or /ratings/sp here would duplicate calls the dashboard
 * already pays for.
 *
 * SP+ DEFENCE lives inside team_ratings.detail_json, not in a column of its
 * own — see loadDefensiveSp() for the shape and the sign convention.
 *
 * POSTSEASON is excluded (season_type = 'regular'). Bowl and playoff games
 * restart their week numbering at 1, which would collide with regular-season
 * weeks on scout_schedule_strength's (season, team, week) primary key and
 * silently overwrite them. If bowl schedule strength is ever wanted, the
 * one-line change is to keep postseason rows at `week + POSTSEASON_OFFSET`
 * (100) so they sort after the regular season and cannot collide; the read
 * API would then need to know to subtract it for display.
 *
 * Resumable by week: SCHED_WEEKS_PER_RUN weeks per firing.
 */

export async function refreshScoutSchedule(env: Env, season: number): Promise<ScoutJobResult> {
  const r = result("sched");
  const db = env.DB;

  const defByTeam = await loadDefensiveSp(db, season, r);

  // Fill in any rank CFBD didn't give us. Ascending, because SP+ defensive
  // rating is points-allowed-style: the MOST NEGATIVE rating is the best
  // defence and gets rank 1.
  const computedRank = new Map<string, number>();
  [...defByTeam.entries()]
    .sort((a, b) => a[1].sp - b[1].sp)
    .forEach(([team], i) => computedRank.set(team, i + 1));

  // Which weeks does the schedule actually cover? `games.season_type` is
  // `TEXT NOT NULL` in schema.sql, so the filter is unconditional.
  const { results: weekRows } = await db
    .prepare(`SELECT DISTINCT week FROM games WHERE season = ? AND season_type = ? ORDER BY week`)
    .bind(season, SEASON_TYPE).all<{ week: number }>();
  const weeks = (weekRows || []).map(w => Number(w.week)).filter(w => Number.isFinite(w));
  if (!weeks.length) {
    r.errors.push("no rows in `games` for this season");
    r.detail = "games table empty for season";
    console.warn(`[scout] sched: ${r.detail}`);
    return r;
  }

  const done = await doneScopes(db, season, "sched", STALE_SEC.sched);
  const pending = weeks.filter(w => !done.has(`w${w}`));
  r.skipped = weeks.length - pending.length;
  if (!pending.length) {
    r.complete = true;
    r.detail = `all ${weeks.length} weeks current`;
    return r;
  }

  const ts = nowSec();
  for (const week of pending.slice(0, SCHED_WEEKS_PER_RUN)) {
    const { results: games } = await db
      .prepare(`SELECT home_team, away_team FROM games WHERE season = ? AND week = ? AND season_type = ?`)
      .bind(season, week, SEASON_TYPE).all<{ home_team: string; away_team: string }>();

    const stmts: D1PreparedStatement[] = [];
    for (const g of games || []) {
      const home = String(g?.home_team ?? "");
      const away = String(g?.away_team ?? "");
      if (!home || !away) continue;
      // Two rows per game: each team's view of it.
      for (const [team, opp, ha] of [[home, away, "home"], [away, home, "away"]] as const) {
        stmts.push(db.prepare(
          `INSERT INTO scout_schedule_strength
             (season, team, week, opponent, home_away, opp_def_sp, opp_def_rank, updated_at)
           VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT(season, team, week) DO UPDATE SET
             opponent=excluded.opponent, home_away=excluded.home_away,
             opp_def_sp=excluded.opp_def_sp, opp_def_rank=excluded.opp_def_rank,
             updated_at=excluded.updated_at`
        ).bind(
          season, team, week, opp, ha,
          defByTeam.get(opp)?.sp ?? null,
          defByTeam.get(opp)?.rank ?? computedRank.get(opp) ?? null,
          ts,
        ));
      }
    }

    const { written, failed } = await writeChunked(db, stmts, `sched:w${week}`);
    r.processed += written;
    await markScope(
      db, season, "sched", `w${week}`, failed ? "error" : "ok",
      `${written} team-weeks${failed ? `, ${failed} failed` : ""}`,
    );
  }

  const left = pending.length - Math.min(pending.length, SCHED_WEEKS_PER_RUN);
  r.complete = left === 0;
  r.detail = `schedule strength: ${r.processed} rows, ${left} weeks pending`;
  console.log(`[scout] ${r.detail}`);
  return r;
}

/**
 * Defensive SP+ per team, from the local `team_ratings` table. Zero CFBD calls.
 *
 * Verified against the live database rather than guessed:
 *   team_ratings(season, system, team, conference, rating, ranking,
 *                detail_json, updated_at)
 * There is no defensive column. `rating`/`ranking` are the team's OVERALL SP+.
 * The offensive and defensive splits live inside `detail_json`:
 *   {"year":2026,"team":"Air Force","rating":-3.2,"ranking":84,
 *    "offense":{"ranking":74,"rating":24.8,...},"defense":{...}}
 * so defence comes out via json_extract, which D1 supports.
 *
 * `system` is lowercase 'sp' (NOT 'SP+'); the other system present is 'fpi'.
 * Live 2026 counts at the time of writing: 139 sp rows, 138 fpi rows.
 *
 * SIGN CONVENTION — SP+ defensive rating is points-allowed-style, so LOWER IS
 * A BETTER DEFENCE. -14.2 is an elite defence; +30 is a sieve. Rank 1 is the
 * most negative rating. Do not sort this descending anywhere in the UI, and
 * do not treat "higher opp_def_sp" as "harder matchup" — it is the opposite:
 * a high opp_def_sp is a SOFT opponent and therefore a good matchup.
 *
 * `$.defense.rating` / `$.defense.ranking` are corroborated but not directly
 * observed: the live sample was truncated mid-object, and the mirror-image
 * `$.offense` sub-object is confirmed to carry `rating` and `ranking` by
 * routes/fantasyScout.ts, which reads `s.offense?.rating` and
 * `s.offense?.ranking` off this same /ratings/sp payload. If the shape turns
 * out to differ, every value comes back NULL and this logs once, loudly,
 * rather than failing: a schedule with no ratings is degraded, a missing
 * schedule is broken.
 *
 * CFBD's own `$.defense.ranking` is preferred when present; when it is NULL
 * but the rating is not, the rank is computed by the caller from the ratings
 * we did get, so opp_def_rank can never disagree with opp_def_sp.
 */
async function loadDefensiveSp(
  db: D1Database, season: number, r: ScoutJobResult,
): Promise<Map<string, { sp: number; rank: number | null }>> {
  const out = new Map<string, { sp: number; rank: number | null }>();
  let rows = 0;
  try {
    const { results } = await db.prepare(
      `SELECT team,
              json_extract(detail_json, '$.defense.rating')  AS def_sp,
              json_extract(detail_json, '$.defense.ranking') AS def_rank
         FROM team_ratings
        WHERE season = ? AND system = ?`
    ).bind(season, SP_SYSTEM).all<{ team: string; def_sp: number | null; def_rank: number | null }>();

    for (const row of results || []) {
      rows++;
      const sp = nullableNum(row?.def_sp);
      if (!row?.team || sp === null) continue;
      const rank = nullableNum(row?.def_rank);
      out.set(String(row.team), { sp, rank: rank === null ? null : Math.round(rank) });
    }
  } catch (e) {
    const msg = `team_ratings json_extract failed: ${String((e as any)?.message || e)}`;
    console.error(`[scout] sched: ${msg}`);
    r.errors.push(msg);
    return out;
  }

  if (!out.size) {
    // Log ONCE per run, loudly. Either the daily ratings cron hasn't run for
    // this season yet, or '$.defense' is not shaped the way we expect.
    const msg = rows === 0
      ? `no team_ratings rows for season ${season} system '${SP_SYSTEM}' — has the daily ratings cron run?`
      : `${rows} SP+ rows found but json_extract($.defense.rating) was NULL on every one — ` +
        `verify the detail_json shape; schedule strength will be written without ratings`;
    console.warn(`[scout] sched: ${msg}`);
    r.errors.push(msg);
  } else {
    const withRank = [...out.values()].filter(v => v.rank !== null).length;
    console.log(`[scout] sched: SP+ defence for ${out.size} teams (${withRank} with CFBD's own ranking)`);
  }
  return out;
}

// ===========================================================================
// 5. SEASON ROLLUP
// ===========================================================================

export interface AggRow {
  player_id: string;
  team: string | null;
  position: string;
  games: number;
  fpts: number;
  best: number;
  floor: number;
  usage_avg: number | null;
  ppa_avg: number | null;
  ppg_last3: number | null;
  ppg_prior3: number | null;
  usage_last3: number | null;
  usage_prior3: number | null;
  boom_qb: number; boom_rb: number; boom_wr: number; boom_te: number; boom_def: number;
}

/**
 * Recompute scout_season_stats from scout_week_stats.
 *
 * Aggregation happens in ONE SQL statement, not in JS over 30k rows: a CTE
 * numbers each player's games most-recent-first, and the outer SELECT pulls
 * the season totals and the last3/prior3 windows out of the same scan.
 * "last 3" means the player's three most recent GAMES PLAYED, not calendar
 * weeks 3 — which is the behaviour you want across a bye.
 *
 * Requires SQLite window functions (ROW_NUMBER OVER). D1's SQLite is well past
 * 3.25, so this is supported, but it is the one query worth eyeballing on the
 * first deploy.
 *
 * Boom counts are computed in SQL against every position's threshold at once,
 * and the right one is picked per player in JS — cheaper than a correlated
 * join against scout_players for a five-entry lookup table.
 *
 * buy_sell is the only part that genuinely needs all players in memory at
 * once: it is a percentile WITHIN POSITION, so it can't be computed on a
 * partial set. Hence the shape of this function — aggregate everything (one
 * query, one row per player), compute percentiles in JS, then write in
 * bounded slices with a resumable cursor.
 *
 * Pass `force` to recompute even when the latest week's ingest is unfinished.
 */
export async function rollupScoutSeason(
  env: Env, season: number, opts: { force?: boolean } = {},
): Promise<ScoutJobResult> {
  const r = result("rollup");
  const db = env.DB;

  const latest = await db
    .prepare(`SELECT MAX(week) w FROM scout_week_stats WHERE season = ?`)
    .bind(season).first<{ w: number | null }>();
  const week = latest?.w != null ? Number(latest.w) : null;
  if (week == null) {
    r.complete = true;
    r.detail = "no week stats yet";
    return r;
  }

  // Rollups run AFTER a week's ingestion is complete, never per batch — a
  // rollup over a half-written week would publish wrong ppg to the API and
  // then look "done".
  if (!opts.force) {
    const weekLog = await readCursor(db, season, "week", String(week));
    if (weekLog.status !== "ok") {
      r.detail = `week ${week} ingest is '${weekLog.status || "missing"}' — deferring rollup`;
      console.log(`[scout] rollup: ${r.detail}`);
      return r;
    }
  }

  const scope = `w${week}`;
  const done = await doneScopes(db, season, "rollup", STALE_SEC.rollup);
  if (done.has(scope)) {
    r.complete = true; r.skipped = 1;
    r.detail = `rollup already current through week ${week}`;
    return r;
  }

  const { results } = await db.prepare(
    `WITH r AS (
       SELECT w.player_id, w.week, w.team, w.fpts, w.usage, w.ppa,
              ROW_NUMBER() OVER (PARTITION BY w.player_id ORDER BY w.week DESC) AS rn
         FROM scout_week_stats w
        WHERE w.season = ?1
     )
     SELECT r.player_id,
            MAX(CASE WHEN r.rn = 1 THEN r.team END)              AS team,
            COALESCE(p.position, 'UNK')                          AS position,
            COUNT(*)                                             AS games,
            ROUND(SUM(r.fpts), 2)                                AS fpts,
            MAX(r.fpts)                                          AS best,
            MIN(r.fpts)                                          AS "floor",
            AVG(r.usage)                                         AS usage_avg,
            AVG(r.ppa)                                           AS ppa_avg,
            AVG(CASE WHEN r.rn <= 3 THEN r.fpts END)             AS ppg_last3,
            AVG(CASE WHEN r.rn BETWEEN 4 AND 6 THEN r.fpts END)  AS ppg_prior3,
            AVG(CASE WHEN r.rn <= 3 THEN r.usage END)            AS usage_last3,
            AVG(CASE WHEN r.rn BETWEEN 4 AND 6 THEN r.usage END) AS usage_prior3,
            SUM(CASE WHEN r.fpts >= ?2 THEN 1 ELSE 0 END)        AS boom_qb,
            SUM(CASE WHEN r.fpts >= ?3 THEN 1 ELSE 0 END)        AS boom_rb,
            SUM(CASE WHEN r.fpts >= ?4 THEN 1 ELSE 0 END)        AS boom_wr,
            SUM(CASE WHEN r.fpts >= ?5 THEN 1 ELSE 0 END)        AS boom_te,
            SUM(CASE WHEN r.fpts >= ?6 THEN 1 ELSE 0 END)        AS boom_def
       FROM r
       LEFT JOIN scout_players p ON p.season = ?1 AND p.player_id = r.player_id
      GROUP BY r.player_id
      ORDER BY r.player_id`
  ).bind(season, BOOM.QB, BOOM.RB, BOOM.WR, BOOM.TE, BOOM_DEFAULT).all<AggRow>();

  const rows = (results || []) as AggRow[];
  if (!rows.length) {
    r.complete = true;
    r.detail = "no rows to roll up";
    return r;
  }

  const buySell = computeBuySell(rows);

  const prev = await readCursor(db, season, "rollup", scope);
  const start = prev.cursor ? rows.findIndex(row => String(row.player_id) > prev.cursor!) : 0;
  const from = start < 0 ? rows.length : start;
  const slice = rows.slice(from, from + ROLLUP_ROWS_PER_RUN);

  const ts = nowSec();
  const stmts = slice.map(row => {
    const games = Number(row.games) || 0;
    const fpts = Number(row.fpts) || 0;
    const pos = String(row.position || "UNK").toUpperCase();
    const boom =
      pos === "QB" ? row.boom_qb :
      pos === "RB" || pos === "FB" ? row.boom_rb :
      pos === "WR" ? row.boom_wr :
      pos === "TE" ? row.boom_te : row.boom_def;
    const last3 = nullableNum(row.ppg_last3);
    const prior3 = nullableNum(row.ppg_prior3);
    const uLast3 = nullableNum(row.usage_last3);
    const uPrior3 = nullableNum(row.usage_prior3);
    return db.prepare(
      `INSERT INTO scout_season_stats
         (season, player_id, team, games, fpts, ppg, best, floor, boom,
          usage_avg, ppa_avg, ppg_last3, ppg_prior3, trend,
          usage_last3, usage_prior3, usage_trend, buy_sell, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(season, player_id) DO UPDATE SET
         team=excluded.team, games=excluded.games, fpts=excluded.fpts, ppg=excluded.ppg,
         best=excluded.best, floor=excluded.floor, boom=excluded.boom,
         usage_avg=excluded.usage_avg, ppa_avg=excluded.ppa_avg,
         ppg_last3=excluded.ppg_last3, ppg_prior3=excluded.ppg_prior3, trend=excluded.trend,
         usage_last3=excluded.usage_last3, usage_prior3=excluded.usage_prior3,
         usage_trend=excluded.usage_trend, buy_sell=excluded.buy_sell,
         updated_at=excluded.updated_at`
    ).bind(
      season, String(row.player_id), row.team ?? null,
      games, round2(fpts), games ? round2(fpts / games) : 0,
      round2(Number(row.best) || 0), round2(Number(row.floor) || 0), Number(boom) || 0,
      round4(nullableNum(row.usage_avg)), round4(nullableNum(row.ppa_avg)),
      round2(last3), round2(prior3),
      // trend is only meaningful once there is something to compare against:
      // a player with fewer than 4 games has no prior window, so NULL, not 0.
      last3 !== null && prior3 !== null ? round2(last3 - prior3) : null,
      round4(uLast3), round4(uPrior3),
      uLast3 !== null && uPrior3 !== null ? round4(uLast3 - uPrior3) : null,
      buySell.get(String(row.player_id)) ?? null,
      ts,
    );
  });

  const { written, failed } = await writeChunked(db, stmts, `rollup:${scope}`);
  r.processed = written;
  const total = prev.written + written;
  const finished = from + slice.length >= rows.length && failed === 0;

  await markScope(
    db, season, "rollup", scope, finished ? "ok" : "partial",
    JSON.stringify({
      cursor: slice.length ? String(slice[slice.length - 1].player_id) : prev.cursor,
      written: total, total: rows.length, failed,
    }),
  );

  r.complete = finished;
  r.detail = `rollup through week ${week}: ${total}/${rows.length}${failed ? `, ${failed} failed` : ""}`;
  console.log(`[scout] ${r.detail}${finished ? " (complete)" : " (resuming next run)"}`);
  return r;
}

/**
 * buy_sell = efficiency percentile − production percentile, within position.
 *
 * Production is ppg (fantasy points per game) — what the box score already
 * paid you. Efficiency is per-play value: ppa_avg when the position group has
 * it, otherwise points per unit of usage as a fallback so the column isn't
 * simply empty before the PPA job first runs. The two metrics are never mixed
 * inside one position group; percentiles are only comparable within one scale.
 *
 * Percentiles are mid-rank (fraction strictly below + half the ties), x100, so
 * the result is a signed number in [-100, 100]:
 *   +30 = efficient but under-produced. Volume is coming. Buy.
 *   -30 = producing beyond the underlying efficiency. Regression risk. Sell.
 *
 * Players with fewer than 2 games are excluded: one big game against a bad
 * defence is not a percentile.
 */
const BUY_SELL_MIN_GAMES = 2;

export function computeBuySell(rows: AggRow[]): Map<string, number> {
  const out = new Map<string, number>();
  const byPos = new Map<string, AggRow[]>();
  for (const row of rows) {
    if ((Number(row.games) || 0) < BUY_SELL_MIN_GAMES) continue;
    const pos = String(row.position || "UNK").toUpperCase();
    if (!byPos.has(pos)) byPos.set(pos, []);
    byPos.get(pos)!.push(row);
  }

  for (const [, group] of byPos) {
    if (group.length < 3) continue; // percentiles over two players are noise

    const withPpa = group.filter(g => nullableNum(g.ppa_avg) !== null).length;
    const usePpa = withPpa >= group.length / 2;

    const eff = (g: AggRow): number | null => {
      if (usePpa) return nullableNum(g.ppa_avg);
      const u = nullableNum(g.usage_avg);
      const games = Number(g.games) || 0;
      if (!u || u <= 0 || !games) return null;
      return (Number(g.fpts) || 0) / games / u; // points per game per unit usage
    };
    const prod = (g: AggRow): number | null => {
      const games = Number(g.games) || 0;
      return games ? (Number(g.fpts) || 0) / games : null;
    };

    const effPct = percentiles(group, eff);
    const prodPct = percentiles(group, prod);
    for (const g of group) {
      const id = String(g.player_id);
      const e = effPct.get(id), p = prodPct.get(id);
      if (e === undefined || p === undefined) continue;
      out.set(id, Math.round((e - p) * 10) / 10);
    }
  }
  return out;
}

/** Mid-rank percentile in [0,100]. Rows whose metric is null are left out. */
function percentiles(group: AggRow[], metric: (g: AggRow) => number | null): Map<string, number> {
  const vals: Array<{ id: string; v: number }> = [];
  for (const g of group) {
    const v = metric(g);
    if (v !== null && Number.isFinite(v)) vals.push({ id: String(g.player_id), v });
  }
  const out = new Map<string, number>();
  const n = vals.length;
  if (n < 2) return out;
  vals.sort((a, b) => a.v - b.v);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && vals[j + 1].v === vals[i].v) j++;
    // Everything strictly below is i items; the tie block spans i..j.
    const pct = ((i + (j - i) / 2) / (n - 1)) * 100;
    for (let k = i; k <= j; k++) out.set(vals[k].id, pct);
    i = j + 1;
  }
  return out;
}

function round2(v: number | null): number | null {
  return v === null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100;
}
function round4(v: number | null): number | null {
  return v === null || !Number.isFinite(v) ? null : Math.round(v * 10000) / 10000;
}

// ===========================================================================
// Status helper — used by the cron driver and worth exposing on an admin route
// ===========================================================================

/** What is finished and what is not, for this season. */
export async function scoutIngestStatus(env: Env, season: number) {
  const { results } = await env.DB.prepare(
    `SELECT job, status, COUNT(*) n, MAX(done_at) last
       FROM scout_ingest_log WHERE season = ? GROUP BY job, status ORDER BY job, status`
  ).bind(season).all<any>();
  const players = await env.DB
    .prepare(`SELECT COUNT(*) c FROM scout_players WHERE season = ?`).bind(season).first<{ c: number }>();
  const weeks = await env.DB
    .prepare(`SELECT COUNT(DISTINCT week) c, MAX(week) w FROM scout_week_stats WHERE season = ?`)
    .bind(season).first<{ c: number; w: number | null }>();
  return {
    season,
    players: players?.c ?? 0,
    weeksScored: weeks?.c ?? 0,
    latestWeek: weeks?.w ?? null,
    log: results || [],
  };
}
