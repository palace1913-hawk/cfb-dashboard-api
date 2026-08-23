import {
  refreshEspnRosters,
  refreshEspnNews,
  linkEspnToScout,
  espnIngestStatus,
  type EspnJobResult,
} from "../lib/espn";
import { seasonOf } from "../routes/fantasy";

/**
 * Scheduled entry points for the ESPN layer.
 *
 * Same shape as src/cron/refreshScout.ts: one exported function per cadence,
 * each a THIN driver that does exactly one bounded unit of work and returns.
 * The batching and bookkeeping live in src/lib/espn.ts, and progress lives in
 * `espn_ingest_log`, so any firing can be the last one without losing ground.
 *
 * One rule is stricter here than anywhere else in the codebase, and it is the
 * reason this file is so defensive for its size: THIS LAYER MAY NEVER BREAK
 * THE APP. ESPN is an undocumented feed that owes us nothing. Every driver
 * below catches everything, logs, and returns void. If these functions ever
 * share a cron slot with a job that matters — and the wiring note below
 * suggests exactly that — an ESPN outage must cost that slot nothing.
 *
 * WIRING (not done here on purpose — src/index.ts is an existing file and the
 * brief for this change was not to touch it). To turn these on, add the
 * import and the cases to src/index.ts's `scheduled()` switch and the matching
 * expressions to wrangler.jsonc's triggers.crons, exactly as written:
 *
 *   import { runRefreshEspnRosters, runRefreshEspnNews } from "./cron/refreshEspn";
 *
 *   case "5 * * * *":
 *     ctx.waitUntil(runRefreshEspnRosters(env));
 *     break;
 *   case "35 * * * *":
 *     ctx.waitUntil(runRefreshEspnNews(env));
 *     break;
 *
 * If the account's cron-trigger cap bites (the README already warns about it),
 * hang runRefreshEspnRosters off the existing `*​/15 5-15 * * SUN,MON` scout
 * week driver instead of giving it a slot — it is bounded and idempotent, so
 * calling it from another handler is safe. Rosters are the one job that wants
 * frequency, because that is where injuries come from.
 */

/** Log a job result the way refreshScout.ts's report() does. */
function report(tag: string, r: EspnJobResult): void {
  const bits = [
    r.complete ? "complete" : "more to do",
    `${r.processed} rows`,
    `${r.espnCalls} espn calls`,
  ];
  if (r.skipped) bits.push(`${r.skipped} skipped`);
  if (r.detail) bits.push(r.detail);
  console.log(`[cron:espn] ${tag}: ${bits.join(" | ")}`);
  for (const e of r.errors) console.error(`[cron:espn] ${tag} error: ${e}`);
}

/**
 * The season this layer works in. `seasonOf` is the same helper the scout and
 * fantasy crons use, so all three agree; if it throws (D1 unavailable) we fall
 * back to the configured season rather than giving up, because a wrong-by-one
 * season here writes to a partition nobody reads, while a crash writes nothing
 * at all and hides the reason.
 */
async function season(env: Env): Promise<number> {
  try {
    return await seasonOf(env);
  } catch (e) {
    const fallback = Number(env.CFBD_SEASON) || new Date().getUTCFullYear();
    console.warn(`[cron:espn] seasonOf failed, using ${fallback}:`, e);
    return fallback;
  }
}

// ===========================================================================
// Rosters, injuries, and the scout link
// ===========================================================================

/**
 * Cadence: HOURLY. Suggested `5 * * * *`.
 *
 * The arithmetic, which is the only reason this cadence is what it is:
 * 138 FBS teams at ROSTER_TEAMS_PER_RUN = 20 is 7 firings for a full sweep,
 * and a roster scope stays fresh for 8 hours. So an hourly cron sweeps the
 * country about three times a day, and a status change ESPN publishes is in
 * `injury_events` within ~8 hours. Firings with nothing to fetch cost two
 * small D1 reads and zero ESPN calls, so over-scheduling is close to free —
 * under-scheduling is not, because a weekly cron would do 20 teams a week and
 * never once get all the way round before the scopes aged out again.
 *
 * Two phases, at most one of which does real work per firing:
 *   1. the next bounded batch of rosters (with the injury diff hanging off it)
 *   2. once rosters are current, one bounded pass of the ESPN->scout linking
 *
 * Linking deliberately comes second and never runs in the same firing as a
 * roster batch: it is pure D1 work over the rows the roster phase just wrote,
 * and there is no point resolving names against a half-written table.
 */
export async function runRefreshEspnRosters(env: Env): Promise<void> {
  try {
    const yr = await season(env);

    const rosters = await refreshEspnRosters(env, yr);
    report("rosters", rosters);
    if (!rosters.complete) return;

    // Rosters are current for now — spend the rest of this firing on links.
    const links = await linkEspnToScout(env, yr);
    report("link", links);
  } catch (e) {
    // Unreachable in principle: every function called above already wraps its
    // own failures. Kept anyway, because "in principle" is what an
    // undocumented upstream is not.
    console.error("[cron:espn] roster driver failed:", e);
  }
}

// ===========================================================================
// News
// ===========================================================================

/**
 * Cadence: hourly, offset from the roster job. Suggested `35 * * * *`.
 *
 * ONE ESPN call and one or two D1 batches — the cheapest job in the codebase.
 * It is separate from the roster driver rather than folded into it precisely
 * because it is cheap: the roster sweep is sometimes complete and sometimes
 * mid-batch, and news should not have to wait on that.
 *
 * refreshEspnNews() no-ops inside its own staleness window, so calling it more
 * often than hourly is harmless but pointless.
 */
export async function runRefreshEspnNews(env: Env): Promise<void> {
  try {
    const yr = await season(env);
    const r = await refreshEspnNews(env, yr);
    report("news", r);
  } catch (e) {
    console.error("[cron:espn] news driver failed:", e);
  }
}

// ===========================================================================
// Manual / admin
// ===========================================================================

/**
 * Several bounded units in one invocation, for an admin route or a
 * hand-triggered backfill of a cold season. Still bounded, still resumable —
 * this is "run a few steps", never "run until finished".
 *
 * The default of 4 steps is ~80 ESPN calls in the worst case, which is a
 * deliberate ceiling: a cold start over 138 teams wants 7 roster steps, and
 * doing them in two invocations is safer than betting one invocation's CPU
 * budget on all of them.
 */
export async function runEspnBackfill(
  env: Env, opts: { season?: number; maxSteps?: number } = {},
): Promise<{ steps: string[]; caughtUp: boolean }> {
  const steps: string[] = [];
  try {
    const yr = opts.season ?? (await season(env));
    const maxSteps = Math.min(10, Math.max(1, opts.maxSteps ?? 4));

    for (let i = 0; i < maxSteps; i++) {
      const rosters = await refreshEspnRosters(env, yr);
      report("backfill rosters", rosters);
      steps.push(`roster:${rosters.processed}`);
      // A step that errored will error again this invocation; give the next
      // one a fresh CPU budget rather than spinning here.
      if (rosters.errors.length) return { steps, caughtUp: false };
      if (rosters.complete) break;
    }

    const links = await linkEspnToScout(env, yr);
    report("backfill link", links);
    steps.push(`link:${links.processed}`);

    const news = await refreshEspnNews(env, yr);
    report("backfill news", news);
    steps.push(`news:${news.processed}`);

    return { steps, caughtUp: links.complete && news.complete };
  } catch (e) {
    console.error("[cron:espn] backfill failed:", e);
    return { steps, caughtUp: false };
  }
}

/** Convenience passthrough so an admin/debug route can show ingest state. */
export async function espnStatus(env: Env) {
  const yr = await season(env);
  return espnIngestStatus(env, yr);
}
