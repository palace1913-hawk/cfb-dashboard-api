import {
  refreshScoutRosters,
  refreshScoutWeek,
  refreshScoutUsageAndPpa,
  refreshScoutSchedule,
  rollupScoutSeason,
  scoutIngestStatus,
  abandonedScopes,
  SEASON_TYPE,
  type ScoutJobResult,
} from "../lib/scout";
import { seasonOf } from "../routes/fantasy";
import { estimateCurrentWeek } from "../lib/week";
import { resolveCurrentWeek } from "../lib/calendar";

/**
 * Scheduled entry points for the Scouting Report.
 *
 * One exported function per cadence. Each is a THIN driver: it decides what
 * the next unfinished piece of work is, does exactly one bounded unit of it,
 * and returns. The heavy lifting, batching and bookkeeping all live in
 * src/lib/scout.ts.
 *
 * The design assumption throughout is that ANY firing can be the last one —
 * CPU limit, subrequest limit, a CFBD timeout. Nothing here loops until done.
 * Progress lives in `scout_ingest_log`, so the next firing resumes rather than
 * restarting, and a scope already logged `ok` costs zero CFBD calls.
 *
 * Recommended cron expressions (see SCOUT-INGEST-NOTES.md for the budget):
 *
 *   "0 2-12 * * TUE"          -> runRefreshScoutRosters
 *   "20 13 * * TUE"           -> runRefreshScoutSchedule
 *   "*\/15 5-15 * * SUN,MON"   -> runRefreshScoutWeek
 *
 * Wire them into src/index.ts's `scheduled()` switch, matching the strings in
 * wrangler.jsonc exactly — Cloudflare passes `event.cron` through verbatim.
 * If the account's cron-trigger cap bites (the README already warns about
 * this), hang runRefreshScoutRosters and runRefreshScoutSchedule off the
 * existing "0 8 * * TUE" teams cron instead of giving them their own slots;
 * only the week driver genuinely needs its own frequent schedule.
 */

/** Log a job result the same way refreshDaily logs its named jobs. */
function report(tag: string, r: ScoutJobResult): void {
  const bits = [
    r.complete ? "complete" : "more to do",
    `${r.processed} rows`,
    `${r.cfbdCalls} cfbd calls`,
  ];
  if (r.skipped) bits.push(`${r.skipped} skipped`);
  if (r.detail) bits.push(r.detail);
  console.log(`[cron:scout] ${tag}: ${bits.join(" | ")}`);
  for (const e of r.errors) console.error(`[cron:scout] ${tag} error: ${e}`);
}

// ===========================================================================
// Weekly — rosters, conferences, AP rank, recruiting stars
// ===========================================================================

/**
 * Cadence: HOURLY ON ONE DAY, not weekly. Suggested `0 2-12 * * TUE` —
 * eleven firings on Tuesday between 02:00 and 12:00 UTC.
 *
 * The hourly-on-one-day shape is deliberate and is the thing to preserve if
 * these expressions get consolidated. 138 teams at ROSTER_TEAMS_PER_RUN=20 is
 * 7 firings; a once-a-week cron would do 20 teams a week and never get all
 * the way round the country before the scopes aged out again. Eleven firings
 * gives 220 team-slots — enough to finish the whole of FBS plus the five
 * recruiting classes inside a single Tuesday, including a cold start.
 *
 * Steady state costs almost nothing: roster scopes live for 30 days
 * (STALE_SEC.roster), so on three Tuesdays out of four every team is skipped
 * without a CFBD call, the team list comes from the cached __teams__ log row
 * rather than /teams/fbs, and the only work done is the free poll_rank sync
 * off local `poll_ranks`. That sync is why the roster job can afford to be
 * monthly: AP rank is the one column on scout_players that moves weekly, and
 * it is refreshed on every firing at zero CFBD cost.
 */
export async function runRefreshScoutRosters(env: Env): Promise<void> {
  try {
    const season = await seasonOf(env);
    const r = await refreshScoutRosters(env, season);
    report("rosters", r);
  } catch (e) {
    // Never let the scouting job take down a cron slot it might share.
    console.error("[cron:scout] rosters failed:", e);
  }
}

// ===========================================================================
// Weekly — schedule strength
// ===========================================================================

/**
 * Cadence: weekly, AFTER the daily ratings refresh has landed. Suggested
 * `20 13 * * TUE` — eight hours after the existing `0 5 * * *` daily cron
 * writes fresh SP+ into `team_ratings`, and after the Tuesday roster block
 * has finished so the two are not competing for CPU.
 *
 * Costs ZERO CFBD calls — it joins `games` to `team_ratings`, both of which
 * the existing crons already keep current. Safe to run more often if wanted;
 * the only reason not to is D1 write volume (~2 rows per game per week).
 *
 * ~14 weeks at 5 weeks per firing is 3 firings for a full rebuild. Because the
 * `sched` scopes age out after 6 days, the weekly cadence rebuilds the whole
 * season each week, picking up the latest SP+ — which is the point: schedule
 * strength is only useful if it reflects current ratings.
 */
export async function runRefreshScoutSchedule(env: Env): Promise<void> {
  try {
    const season = await seasonOf(env);
    // Up to three bounded passes in one firing — this job makes no CFBD calls
    // at all, so the only budget it spends is D1 writes and CPU.
    for (let i = 0; i < 3; i++) {
      const r = await refreshScoutSchedule(env, season);
      report("schedule", r);
      if (r.complete || r.errors.length) break;
    }
  } catch (e) {
    console.error("[cron:scout] schedule failed:", e);
  }
}

// ===========================================================================
// In-season driver — box scores, usage/PPA, rollup
// ===========================================================================

/**
 * Cadence: frequently through the post-game window. Suggested
 * `*\/15 5-15 * * SUN,MON` — every 15 minutes from 05:00 to 15:59 UTC on
 * Sunday and Monday, i.e. from just after the last Saturday night game goes
 * final through Monday morning US time.
 *
 * Frequency is cheap here and correctness depends on it: each firing does ONE
 * bounded phase, so a week that needs 2 ingest passes + usage + PPA + rollup
 * needs 5 firings to fully land. Firings with nothing to do exit after two
 * small D1 reads and make no CFBD call at all, so over-scheduling costs
 * essentially nothing.
 *
 * Phase order, one per firing:
 *   0. cold start — no roster yet, so take one bounded roster batch instead
 *   1. the earliest week that isn't fully ingested
 *   2. usage snapshot, then PPA snapshot (one bulk call each)
 *   3. the season rollup, which only runs once the week's ingest is 'ok'
 */
export async function runRefreshScoutWeek(env: Env): Promise<void> {
  try {
    const season = await seasonOf(env);
    await scoutStep(env, season);
  } catch (e) {
    console.error("[cron:scout] week driver failed:", e);
  }
}

/**
 * One phase of work. Exported so an admin route can drive a backfill by
 * calling it repeatedly, and so the phase logic is testable on its own.
 * Returns the phase it ran and whether the whole pipeline is now caught up.
 */
export async function scoutStep(
  env: Env, season: number,
): Promise<{ phase: string; caughtUp: boolean; result?: ScoutJobResult }> {
  const db = env.DB;

  // --- phase 0: cold start -------------------------------------------------
  // Week stats are only stored for players already in scout_players, so an
  // empty roster table means every ingest pass would write nothing. Rather
  // than idle until Tuesday, take one bounded roster batch here.
  const players = await db
    .prepare(`SELECT COUNT(*) c FROM scout_players WHERE season = ?`)
    .bind(season).first<{ c: number }>();
  if ((players?.c ?? 0) === 0) {
    const r = await refreshScoutRosters(env, season);
    report("cold-start rosters", r);
    return { phase: "roster", caughtUp: false, result: r };
  }

  // --- phase 1: the earliest week that still needs box scores --------------
  const upTo = Math.max(1, await resolveCurrentWeek(env.DB, season));
  const { results: logged } = await db
    .prepare(`SELECT scope FROM scout_ingest_log WHERE season = ? AND job = 'week' AND status = 'ok'`)
    .bind(season).all<{ scope: string }>();
  const doneWeeks = new Set((logged || []).map(l => Number(l.scope)));

  // A week CFBD permanently fails on (a 404, a rejected param) is abandoned
  // after MAX_ATTEMPTS and must stop being offered. The driver always picks
  // the EARLIEST unfinished week, so without this one dead week would wedge
  // every later week behind it for the rest of the season.
  for (const scope of await abandonedScopes(db, season, "week")) doneWeeks.add(Number(scope));

  // Only consider weeks `games` says are FINISHED, not merely started. Two
  // reasons, and the second one is a real quota leak if you get it wrong:
  //   1. Asking CFBD for week 12's box scores in September is a wasted call.
  //   2. refreshScoutWeek refuses to mark a week 'ok' while any game in it is
  //      still in progress (a `week` scope never expires, so freezing a half-
  //      played week would be permanent). If the driver kept handing it a
  //      live week, every single firing would spend a CFBD call re-walking it
  //      — 44 wasted calls across a Sunday. So the gate lives here.
  // Regular season only, matching the `seasonType` passed to /games/players.
  // Postseason restarts week numbering at 1, which would collide with the
  // regular season on scout_week_stats' (season, week, player_id) key.
  const { results: weekRows } = await db
    .prepare(
      `SELECT week,
              SUM(CASE WHEN completed = 1 THEN 1 ELSE 0 END) AS done,
              SUM(CASE WHEN completed = 0 THEN 1 ELSE 0 END) AS pending,
              MAX(start_date) AS last_start
         FROM games
        WHERE season = ? AND week <= ? AND season_type = ?
        GROUP BY week
        ORDER BY week`
    ).bind(season, upTo, SEASON_TYPE).all<{ week: number; done: number; pending: number; last_start: string | null }>();

  // A game that is cancelled or simply never flipped to completed=1 would
  // otherwise block its week forever. After three days past the last kickoff,
  // take what CFBD has and close the week out.
  const STUCK_MS = 3 * 24 * 3600 * 1000;
  const eligible = (weekRows || [])
    .filter(w => Number(w.done) > 0)
    .map(w => {
      const startedLongAgo = w.last_start
        ? Date.now() - new Date(w.last_start).getTime() > STUCK_MS
        : false;
      return { week: Number(w.week), pending: Number(w.pending) || 0, stuck: startedLongAgo };
    })
    .filter(w => Number.isFinite(w.week) && (w.pending === 0 || w.stuck));

  // Earliest first: this is what makes the driver double as a backfill. A
  // season started mid-way through catches up one week per firing sequence,
  // oldest to newest, without any separate backfill path.
  const next = eligible.find(w => !doneWeeks.has(w.week));
  if (next !== undefined) {
    // `force` only for the stuck case — it is what lets refreshScoutWeek mark
    // a week done despite games that will never be marked complete.
    const r = await refreshScoutWeek(env, season, next.week, { force: next.pending > 0 });
    report(`week ${next.week}${next.pending > 0 ? " (forced, stale games)" : ""}`, r);
    return { phase: `week:${next.week}`, caughtUp: false, result: r };
  }
  const started = eligible.map(w => w.week);

  // --- phase 2: usage + PPA snapshots --------------------------------------
  const up = await refreshScoutUsageAndPpa(env, season);
  if (!up.complete) {
    report("usage/ppa", up);
    return { phase: "usage+ppa", caughtUp: false, result: up };
  }

  // --- phase 3: season rollup ----------------------------------------------
  // Deliberately last, and deliberately not run per ingest batch: it publishes
  // ppg / trend / buy_sell straight to the read API, and a rollup over a
  // half-written week would show wrong numbers and then look finished.
  const roll = await rollupScoutSeason(env, season);
  if (!roll.complete) {
    report("rollup", roll);
    return { phase: "rollup", caughtUp: false, result: roll };
  }

  console.log(`[cron:scout] caught up through week ${started[started.length - 1] ?? "-"}`);
  return { phase: "idle", caughtUp: true, result: roll };
}

// ===========================================================================
// Manual backfill — for an admin route or a hand-triggered cron
// ===========================================================================

/**
 * Runs up to `maxSteps` phases in one invocation. Each phase is already
 * bounded, so this is "several bounded units", not "run until finished" — it
 * still stops early rather than risking the CPU limit, and it still returns a
 * `caughtUp` flag the caller can loop on.
 *
 * Default of 4 is sized so a single invocation stays well inside a scheduled
 * Worker's budget even when every phase does real work (worst case ~4 CFBD
 * calls and ~5000 D1 row writes).
 */
export async function runScoutBackfill(
  env: Env, opts: { season?: number; maxSteps?: number } = {},
): Promise<{ steps: string[]; caughtUp: boolean }> {
  const season = opts.season ?? (await seasonOf(env));
  const maxSteps = Math.min(12, Math.max(1, opts.maxSteps ?? 4));
  const steps: string[] = [];
  for (let i = 0; i < maxSteps; i++) {
    const out = await scoutStep(env, season);
    steps.push(out.phase);
    if (out.caughtUp) return { steps, caughtUp: true };
    // A phase that errored out will just error again this invocation; give
    // the next firing a fresh CPU budget instead of spinning here.
    if (out.result && out.result.errors.length) break;
  }
  return { steps, caughtUp: false };
}

/** Convenience passthrough so an admin/debug route can show ingest state. */
export async function scoutStatus(env: Env) {
  const season = await seasonOf(env);
  return scoutIngestStatus(env, season);
}
