import { Hono } from "hono";
import { estimateCurrentWeek } from "../lib/week";
import { computeModelRanking, computeAiRanking, explainDisagreements } from "../lib/cfp";
import { verifyAdminKey } from "../lib/adminAuth";
import { resolveCurrentWeek } from "../lib/calendar";

// CFP Projection — read-mostly views over the cfp_* tables.
//
// Three rules shape every route in this file.
//
// 1. The API reads what the weekly job wrote; it never ranks anything inside a
//    request. computeModelRanking() walks every completed game for every FBS
//    team and computes SoS across the whole league — that is a job, not a
//    request. The GET routes are filtered ORDER BY ... LIMIT reads off
//    cfp_rankings / cfp_bracket / cfp_bubble and nothing else.
//
// 2. Preseason is the NORMAL state, not an error. Today (Aug 2026) the season
//    has not started, no ranking has ever run, and every one of these tables is
//    empty. So `ready` is computed once per request from cfp_rankings, and a
//    not-ready answer still carries every container the page maps over — empty
//    — plus the flag, so the page renders its preseason state without
//    special-casing a status code or null-checking every field.
//
// 3. The model-vs-AI comparison is the feature, so /rankings computes the
//    disagreement set server-side. Making the page diff two 25-row arrays would
//    mean every client reimplementing the gap rule, and they would drift.
//
// Everything user-supplied is bound, never interpolated: `source` is whitelisted
// against exactly two literals, `week` and `limit` are coerced to clamped
// integers, `school` goes into a bound parameter.

export const cfpRoute = new Hono<{ Bindings: Env }>();

// The only two values cfp_rankings.source is ever allowed to hold. Anything
// else from a query string is bad input, not an empty result.
const SOURCES = ["model", "ai"] as const;
type Source = (typeof SOURCES)[number];
// /admin/run additionally accepts "both", which is not a stored source.
const RUN_SOURCES = ["model", "ai", "explain", "both"] as const;

// Week bounds. 0 is meaningful (CFBD has a week 0, and meta reports week 0
// preseason); the regular season runs to 15 and conference championship week
// lands at 16, so 20 is generous headroom without letting week=999999 through.
const MIN_WEEK = 0;
const MAX_WEEK = 20;

// Straight seeding, 2026 rules: seeds 5-12 meet in the first round at the
// better seed's home stadium. The pairing is fixed by the rules, so it is
// derived here rather than trusted from cfp_bracket.opponent — see
// CFP-ROUTES-NOTES.md.
const FIRST_ROUND_PAIRS: Array<[number, number]> = [
  [5, 12],
  [6, 11],
  [7, 10],
  [8, 9],
];
const BYE_SEEDS = 4;
const FIELD_SIZE = 12;

// A three-spot gap is the smallest one worth a row on the comparison strip;
// below that the two rankings are effectively agreeing.
const DISAGREEMENT_MIN_GAP = 3;

// The real committee's first release lands in early November, around week 10.
// Before that this feature is projecting, and the spec is explicit that the
// output must be labelled as such rather than presented as a committee ranking.
const COMMITTEE_FIRST_WEEK = 10;

const TOP_N = 25;

// ---- small helpers -------------------------------------------------------

// score / delta / sos_rank / reason are all nullable in cfp-schema.sql, and in
// preseason (and for source='ai', which never stores a score) they are null on
// purpose. Every read of them goes through these so a null becomes JSON null
// rather than 0 or NaN — a team with no previous week has no delta, and
// printing "0" there would claim it held its place.
function numOrNull(v: any): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function intOrNull(v: any): number | null {
  const n = numOrNull(v);
  return n === null ? null : Math.trunc(n);
}
function r2(v: any): number | null {
  const n = numOrNull(v);
  return n === null ? null : Math.round(n * 100) / 100;
}
function intIn(v: any, def: number, min: number, max: number): number {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

// `source` reaches SQL, so it is matched against the literal whitelist and
// never passed through. An unrecognised value is rejected rather than silently
// treated as "both" — a typo that quietly returns twice the data is worse than
// a 400.
function sourceOf(v: any): { source: Source | null; bad: boolean } {
  const raw = v === undefined || v === null ? "" : String(v).trim().toLowerCase();
  if (raw === "") return { source: null, bad: false };
  if ((SOURCES as readonly string[]).includes(raw)) return { source: raw as Source, bad: false };
  return { source: null, bad: true };
}

// ?week= is clamped, never rejected: a stale bookmark pointing at week 40
// should show the last real week, not an error page. A non-numeric week is
// treated as absent so the caller falls through to "latest week with data".
function weekOf(raw: any): { week: number | null; clamped: boolean } {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { week: null, clamped: false };
  }
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return { week: null, clamped: false };
  const w = Math.min(MAX_WEEK, Math.max(MIN_WEEK, n));
  return { week: w, clamped: w !== n };
}

// The deployed fantasy and scout routes let ff_config override the season;
// same precedence here so the CFP page and the rest of the dashboard can never
// disagree about which year they are showing.
async function seasonOf(env: Env): Promise<number> {
  const row = await env.DB.prepare(`SELECT value FROM ff_config WHERE key = 'season'`)
    .first<{ value: string }>()
    .catch(() => null);
  const n = Number(row?.value || env.CFBD_SEASON);
  return Number.isFinite(n) && n > 1900 ? Math.trunc(n) : new Date().getUTCFullYear();
}
async function seasonParam(c: any): Promise<number> {
  const q = c.req.query("season");
  if (q !== undefined && q !== "") {
    const n = Math.trunc(Number(q));
    if (Number.isFinite(n) && n >= 2000 && n <= 2100) return n;
  }
  return seasonOf(c.env);
}

// cfp_config is seven rows. Read it whole and let callers pick, rather than one
// round trip per tunable.
async function cfpConfig(env: Env): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const res = await env.DB.prepare(`SELECT key, value FROM cfp_config`)
    .all<{ key: string; value: string }>()
    .catch(() => null);
  for (const r of res?.results || []) out[String(r.key)] = String(r.value);
  return out;
}

// Workers AI is a binding, not a config flag: ai_enabled='1' with no binding
// bound in wrangler.jsonc still cannot run. Both have to be true before /meta
// tells the page the AI column exists, and before /admin/run spends money.
function hasAiBinding(env: Env): boolean {
  return !!(env as any).AI;
}
function aiEnabledFrom(env: Env, cfg: Record<string, string>): boolean {
  const flag = cfg.ai_enabled === undefined ? "1" : cfg.ai_enabled;
  return flag !== "0" && flag.toLowerCase() !== "false" && hasAiBinding(env);
}

// Pre-November output is a projection, not a committee ranking. The spec is
// explicit about this, so the label ships with the data instead of the page
// having to know the committee's calendar.
function labelFor(week: number): "projection" | "committee-window" {
  return week >= COMMITTEE_FIRST_WEEK ? "committee-window" : "projection";
}

// ---- readiness -----------------------------------------------------------

// One place decides whether there is anything to show. `ready` is about
// cfp_rankings only: games can be played and ratings ingested, but until the
// weekly job has written a ranking there is no CFP projection to render.
//
// weeksPlayed comes from completed regular-season games because that is what
// the model's preseason decay is measured in, and it is what tells the page
// "the season hasn't started" as opposed to "the job hasn't run".
//
// Wrapped end to end: if cfp-schema.sql has not been applied yet the batch
// throws on a missing table, and the honest answer is ready:false with a note,
// not a 500 on the page's very first request.
type Readiness = {
  season: number;
  ready: boolean;
  latestWeek: number;
  rankedWeeks: number;
  weeksPlayed: number;
  latestPlayedWeek: number;
  bySource: Record<Source, { latestWeek: number; rows: number }>;
  currentWeek: number;
  currentWeekSource: "data" | "calendar" | "estimate";
  error: string | null;
};

async function readiness(env: Env, season: number): Promise<Readiness> {
  const empty: Readiness = {
    season,
    ready: false,
    latestWeek: 0,
    rankedWeeks: 0,
    weeksPlayed: 0,
    latestPlayedWeek: 0,
    bySource: { model: { latestWeek: 0, rows: 0 }, ai: { latestWeek: 0, rows: 0 } },
    currentWeek: 1,
    currentWeekSource: "estimate",
    error: null,
  };

  let rankRes: any = null;
  let gameRes: any = null;
  let srcRes: any = null;
  try {
    [rankRes, gameRes, srcRes] = await env.DB.batch<any>([
      env.DB.prepare(
        `SELECT COUNT(*) AS n, COUNT(DISTINCT week) AS weeks, COALESCE(MAX(week), 0) AS latest
           FROM cfp_rankings WHERE season = ?`
      ).bind(season),
      env.DB.prepare(
        `SELECT COUNT(DISTINCT week) AS weeks, COALESCE(MAX(week), 0) AS latest
           FROM games
          WHERE season = ? AND season_type = 'regular' AND COALESCE(completed, 0) = 1`
      ).bind(season),
      env.DB.prepare(
        `SELECT source, COUNT(*) AS n, COALESCE(MAX(week), 0) AS latest
           FROM cfp_rankings WHERE season = ? GROUP BY source`
      ).bind(season),
    ]);
  } catch (e: any) {
    // Almost always "no such table: cfp_rankings" — the migration has not been
    // run. Degrade to the preseason shape so the page still renders.
    return { ...empty, error: `cfp tables unavailable: ${String(e?.message || e)}` };
  }

  const rank = (rankRes?.results || [])[0] || {};
  const game = (gameRes?.results || [])[0] || {};
  const rows = Number(rank.n ?? 0) || 0;
  const latestWeek = Number(rank.latest ?? 0) || 0;
  const weeksPlayed = Number(game.weeks ?? 0) || 0;
  const latestPlayedWeek = Number(game.latest ?? 0) || 0;

  const bySource: Readiness["bySource"] = {
    model: { latestWeek: 0, rows: 0 },
    ai: { latestWeek: 0, rows: 0 },
  };
  for (const r of (srcRes?.results || []) as any[]) {
    const s = String(r.source || "");
    if ((SOURCES as readonly string[]).includes(s)) {
      bySource[s as Source] = {
        latestWeek: Number(r.latest ?? 0) || 0,
        rows: Number(r.n ?? 0) || 0,
      };
    }
  }

  // Played games still win: the moment one is final, the data decides. Below
  // that, the calendar table gives the real week boundaries, and only if it
  // has not been ingested does the date estimate get a say. currentWeekSource
  // reports which of the three answered.
  let currentWeek: number;
  let currentWeekSource: "data" | "calendar" | "estimate";
  if (latestPlayedWeek > 0) {
    currentWeek = latestPlayedWeek;
    currentWeekSource = "data";
  } else {
    try {
      const cal = await env.DB
        .prepare(`SELECT COUNT(*) AS c FROM season_calendar WHERE season = ?`)
        .bind(season).first<{ c: number }>();
      currentWeekSource = (cal?.c ?? 0) > 0 ? "calendar" : "estimate";
      currentWeek = intIn(await resolveCurrentWeek(env.DB, season), 1, 1, MAX_WEEK);
    } catch {
      currentWeekSource = "estimate";
      currentWeek = 1;
    }
  }

  return {
    season,
    ready: rows > 0,
    latestWeek,
    rankedWeeks: Number(rank.weeks ?? 0) || 0,
    weeksPlayed,
    latestPlayedWeek,
    bySource,
    currentWeek,
    currentWeekSource,
    error: null,
  };
}

// Routes that genuinely need a ranking answer 503 per the contract, but the
// body still carries ready:false and every container the page maps over, so
// "the season hasn't started" and "the API fell over" are distinguishable
// without reading the status code.
function notReady(c: any, season: number, extra: Record<string, unknown>) {
  return c.json(
    {
      error: "No CFP ranking has been computed for this season yet.",
      ready: false,
      season,
      ...extra,
    },
    503
  );
}

// The row shape /rankings and /history share. Every nullable column is guarded.
function rankingRow(r: any) {
  return {
    rank: Number(r.rank) || 0,
    school: r.school ?? "",
    conference: r.conference ?? null,
    delta: intOrNull(r.delta),
    prev_rank: intOrNull(r.prev_rank),
    wins: Number(r.wins ?? 0) || 0,
    losses: Number(r.losses ?? 0) || 0,
    sos_rank: intOrNull(r.sos_rank),
    // NULL for every AI row by design (cfp_rankings.score: "ai: NULL").
    score: r2(r.score),
    reason: r.reason ?? null,
  };
}

// Schools ranked by BOTH sources, ordered by how hard they disagree. Computed
// here rather than on the page: the gap rule is part of the contract, and two
// clients implementing it separately would drift.

/**
 * Attach the AI's argument for each gap, written by the separate "explain"
 * pass. A missing explanation is normal — the gaps are stored first and the
 * explanation is best-effort — so this never fails the request.
 */
async function withExplanations(
  env: Env, season: number, week: number,
  rows: Array<{ school: string; modelRank: number; aiRank: number; gap: number; favors: Source }>
) {
  if (!rows.length) return rows;
  try {
    const { results } = await env.DB.prepare(
      `SELECT school, explanation FROM cfp_disagreements WHERE season = ? AND week = ?`
    ).bind(season, week).all<{ school: string; explanation: string | null }>();
    const by = new Map((results || []).map(r => [String(r.school), r.explanation]));
    return rows.map(r => ({ ...r, explanation: by.get(r.school) ?? null }));
  } catch {
    return rows.map(r => ({ ...r, explanation: null }));
  }
}

function disagreementsOf(
  model: ReturnType<typeof rankingRow>[],
  ai: ReturnType<typeof rankingRow>[]
) {
  const aiRanks = new Map<string, number>();
  for (const r of ai) if (r.school) aiRanks.set(r.school, r.rank);

  const out: Array<{
    school: string;
    modelRank: number;
    aiRank: number;
    gap: number;
    favors: Source;
  }> = [];

  for (const m of model) {
    const aiRank = aiRanks.get(m.school);
    // A team only one source ranked is not a disagreement, it is a
    // non-comparison — the other source may simply have a shorter list.
    if (aiRank === undefined) continue;
    const gap = Math.abs(aiRank - m.rank);
    if (gap < DISAGREEMENT_MIN_GAP) continue;
    out.push({
      school: m.school,
      modelRank: m.rank,
      aiRank,
      gap,
      // Which source thinks more of them — the interesting half of the gap,
      // which an absolute value alone throws away.
      favors: m.rank < aiRank ? "model" : "ai",
    });
  }

  // Biggest gap first. Ties break on the better of the two ranks (a 4-vs-11
  // fight matters more than 18-vs-25) and then alphabetically, so the order is
  // stable across requests instead of depending on SQLite's row order.
  out.sort(
    (a, b) =>
      b.gap - a.gap ||
      Math.min(a.modelRank, a.aiRank) - Math.min(b.modelRank, b.aiRank) ||
      a.school.localeCompare(b.school)
  );
  return out;
}

// ---- GET /meta -----------------------------------------------------------
// Never 503s. This is the route the page asks first to find out whether
// anything else is worth asking for, so it has to answer during preseason,
// before the migration has run, and with the AI binding absent.
cfpRoute.get("/meta", async (c) => {
  const season = await seasonParam(c);
  const meta = await readiness(c.env, season);
  const cfg = await cfpConfig(c.env);

  // Latest run per source. cfp_runs holds at most one row per (week, source),
  // so this is a few dozen rows a season — cheap to read whole and pick from.
  const runs = await c.env.DB.prepare(
    `SELECT source, status, model, ms, week, done_at
       FROM cfp_runs WHERE season = ? ORDER BY done_at DESC`
  )
    .bind(season)
    .all<any>()
    .catch(() => null);

  const lastRun: Record<string, number | null> = { model: null, ai: null };
  const lastRunStatus: Record<string, string | null> = { model: null, ai: null };
  const lastRunWeek: Record<string, number | null> = { model: null, ai: null };
  for (const r of (runs?.results || []) as any[]) {
    const s = String(r.source || "");
    if (!(SOURCES as readonly string[]).includes(s)) continue;
    if (lastRun[s] !== null) continue; // ordered DESC, so the first is newest
    lastRun[s] = intOrNull(r.done_at);
    lastRunStatus[s] = r.status ?? null;
    lastRunWeek[s] = intOrNull(r.week);
  }

  // Which weeks the page's week-picker may offer. Distinct weeks only, so a
  // week the model ran but the AI did not still appears.
  const weeksRes = await c.env.DB.prepare(
    `SELECT DISTINCT week FROM cfp_rankings WHERE season = ? ORDER BY week`
  )
    .bind(season)
    .all<any>()
    .catch(() => null);
  const weeks = ((weeksRes?.results || []) as any[])
    .map((r) => intOrNull(r.week))
    .filter((w): w is number => w !== null);

  return c.json({
    season,
    // 0 preseason, exactly as the contract's example shows.
    week: meta.latestWeek,
    weeksPlayed: meta.weeksPlayed,
    ready: meta.ready,
    lastRun,
    aiModel: cfg.ai_model ?? null,
    aiEnabled: aiEnabledFrom(c.env, cfg),

    // ---- additive, all documented in CFP-ROUTES-NOTES.md ----
    latestWeek: meta.latestWeek,
    weeks,
    bySource: meta.bySource,
    lastRunStatus,
    lastRunWeek,
    // ai_enabled is set, but no AI binding is bound to this Worker. Without
    // this the page cannot tell "switched off" from "not deployed".
    aiBinding: hasAiBinding(c.env),
    latestPlayedWeek: meta.latestPlayedWeek,
    currentWeek: meta.currentWeek,
    // "data" once a game is final; "estimate" only preseason. A week number
    // sourced from the estimate must not be printed as fact.
    currentWeekSource: meta.currentWeekSource,
    // Pre-November output is a projection, not a committee ranking.
    label: labelFor(meta.latestWeek),
    ...(meta.error ? { error: meta.error } : {}),
  });
});

// ---- GET /rankings -------------------------------------------------------
// `source` omitted returns BOTH lists plus the computed disagreement set, which
// is the whole point of the feature. `source=model|ai` returns just that list;
// the other key comes back null (not []) so "you didn't ask for it" is
// distinguishable from "it ran and produced nothing".
cfpRoute.get("/rankings", async (c) => {
  const season = await seasonParam(c);
  const { source, bad } = sourceOf(c.req.query("source"));
  if (bad) return c.json({ error: `source must be one of: ${SOURCES.join(", ")}` }, 400);

  const meta = await readiness(c.env, season);
  const { week: askedWeek, clamped } = weekOf(c.req.query("week"));
  const limit = intIn(c.req.query("limit"), TOP_N, 1, 50);

  // With no ?week=, show the newest week the REQUESTED scope actually has. If
  // only the model has run for week 4, ?source=ai should land on the AI's own
  // latest week rather than an empty week 4.
  const fallbackWeek = source ? meta.bySource[source].latestWeek : meta.latestWeek;
  const week = askedWeek === null ? fallbackWeek : askedWeek;

  const base = {
    season,
    week,
    weekSource: askedWeek === null ? "latest" : clamped ? "clamped" : "query",
    source: source ?? "both",
    limit,
    label: labelFor(week),
    ready: meta.ready,
  };

  if (!meta.ready) {
    return notReady(c, season, {
      ...base,
      model: [],
      ai: [],
      disagreements: [],
      ...(meta.error ? { detail: meta.error } : {}),
    });
  }

  // One statement per source, issued together. Two round trips would double
  // the latency of the page's main request for no benefit; batch() sends both
  // in a single D1 call. The ORDER BY is fully served by idx_cfp_rank
  // (season, week, source, rank).
  const sql = `SELECT rank, school, conference, score, prev_rank, delta,
                      wins, losses, sos_rank, reason
                 FROM cfp_rankings
                WHERE season = ? AND week = ? AND source = ?
                ORDER BY rank
                LIMIT ?`;

  const wanted: Source[] = source ? [source] : ["model", "ai"];
  const res = await c.env.DB.batch<any>(
    wanted.map((s) => c.env.DB.prepare(sql).bind(season, week, s, limit))
  );

  const lists: Partial<Record<Source, ReturnType<typeof rankingRow>[]>> = {};
  wanted.forEach((s, i) => {
    lists[s] = ((res[i]?.results || []) as any[]).map(rankingRow);
  });

  const model = lists.model ?? null;
  const ai = lists.ai ?? null;
  const hasData = (model?.length || 0) > 0 || (ai?.length || 0) > 0;

  return c.json({
    ...base,
    model,
    ai,
    // Only meaningful when both lists were fetched. Asking for one source and
    // getting a disagreement array computed against nothing would be a lie, so
    // it is null in that case rather than [].
    disagreements: model && ai ? await withExplanations(c.env, season, week, disagreementsOf(model, ai)) : null,
    // ready is true (some week has a ranking) but THIS week does not — an old
    // bookmark, or a week the job has not reached. 200, because the season is
    // under way and the answer is correct; the flag says the list is genuinely
    // empty rather than filtered to nothing.
    weekHasData: hasData,
    ...(hasData
      ? {}
      : { note: `No ranking stored for week ${week}. Latest is week ${meta.latestWeek}.` }),
  });
});

// ---- GET /bracket --------------------------------------------------------
// The 12-team field as the weekly job built it, plus the four first-round games
// and the bubble. Seeds, byes and hosting all come from cfp_bracket; the
// PAIRING is derived here because the 2026 rules fix it (5v12, 6v11, 7v10, 8v9,
// better seed hosts) and deriving it means the page cannot render a broken
// bracket from a half-written row.
cfpRoute.get("/bracket", async (c) => {
  const season = await seasonParam(c);
  const meta = await readiness(c.env, season);
  const { week: askedWeek, clamped } = weekOf(c.req.query("week"));

  // The bracket is built from the MODEL ranking, so its natural default week is
  // the model's latest, not the AI's.
  const fallbackWeek = meta.bySource.model.latestWeek || meta.latestWeek;
  const week = askedWeek === null ? fallbackWeek : askedWeek;

  const base = {
    season,
    week,
    weekSource: askedWeek === null ? "latest" : clamped ? "clamped" : "query",
    label: labelFor(week),
    ready: meta.ready,
    // Straight seeding is the 2026 change: the four highest-ranked teams
    // overall get the byes, champion or not. Stated in the payload so the page
    // can caption it without hardcoding a rule that changed this year.
    seedingRule: "straight",
  };

  if (!meta.ready) {
    return notReady(c, season, {
      ...base,
      seeds: [],
      firstRound: [],
      bubble: [],
      bracketReady: false,
      ...(meta.error ? { detail: meta.error } : {}),
    });
  }

  const [seedRes, bubbleRes] = await c.env.DB.batch<any>([
    c.env.DB.prepare(
      `SELECT seed, school, conference, bid, model_rank, bye, opponent, host
         FROM cfp_bracket WHERE season = ? AND week = ? ORDER BY seed`
    ).bind(season, week),
    c.env.DB.prepare(
      `SELECT rank, school, conference, note
         FROM cfp_bubble WHERE season = ? AND week = ? ORDER BY rank`
    ).bind(season, week),
  ]);

  const seeds = ((seedRes?.results || []) as any[]).map((r) => ({
    seed: Number(r.seed) || 0,
    school: r.school ?? "",
    conference: r.conference ?? null,
    bid: r.bid ?? null,
    // Integer columns with a DEFAULT 0 that the page wants as booleans.
    bye: Number(r.bye ?? 0) === 1,
    opponent: r.opponent ?? null,
    host: Number(r.host ?? 0) === 1,
    model_rank: intOrNull(r.model_rank),
  }));

  const bySeed = new Map<number, (typeof seeds)[number]>();
  for (const s of seeds) bySeed.set(s.seed, s);

  const firstRound: Array<Record<string, unknown>> = [];
  const missingSeeds: number[] = [];
  for (const [homeSeed, awaySeed] of FIRST_ROUND_PAIRS) {
    const home = bySeed.get(homeSeed);
    const away = bySeed.get(awaySeed);
    if (!home || !away) {
      // A half-written bracket (the job died mid-write) drops the affected game
      // and says which seeds were missing, instead of emitting a matchup with a
      // null team that the page would render as a blank card.
      if (!home) missingSeeds.push(homeSeed);
      if (!away) missingSeeds.push(awaySeed);
      continue;
    }
    firstRound.push({
      // Lower seed number = better seed = host, per the 2026 rules.
      home,
      away,
      // If cfp_bracket.opponent disagrees with the rule-derived pairing the
      // compute wrote something wrong. Surfaced rather than silently papered
      // over, because it is exactly the bug you want to see immediately.
      ...(home.opponent && home.opponent !== away.school ? { pairingMismatch: true } : {}),
    });
  }

  const bubble = ((bubbleRes?.results || []) as any[]).map((r) => ({
    rank: Number(r.rank) || 0,
    school: r.school ?? "",
    conference: r.conference ?? null,
    // Nullable, and null in most weeks — only the first team out gets a note.
    note: r.note ?? null,
  }));

  const bracketReady = seeds.length === FIELD_SIZE;

  return c.json({
    ...base,
    seeds,
    firstRound,
    bubble,
    // The season is under way, so this is a 200 either way; bracketReady says
    // whether a full 12-team field is actually present for this week.
    bracketReady,
    byeSeeds: seeds.filter((s) => s.bye).map((s) => s.seed),
    ...(bracketReady
      ? {}
      : {
          note: seeds.length
            ? `Partial bracket: ${seeds.length}/${FIELD_SIZE} seeds stored for week ${week}.`
            : `No bracket stored for week ${week}. Latest ranking is week ${meta.latestWeek}.`,
          ...(missingSeeds.length ? { missingSeeds: [...new Set(missingSeeds)].sort((a, b) => a - b) } : {}),
          expectedByes: BYE_SEEDS,
        }),
  });
});

// ---- GET /history --------------------------------------------------------
// One school's rank by week for both sources — drives the sparkline. Returned
// as two parallel series plus the union of weeks, so the page can plot them on
// one axis without reconciling gaps itself (the AI can be missing a week the
// model has, whenever an AI run failed).
cfpRoute.get("/history", async (c) => {
  const season = await seasonParam(c);
  const school = String(c.req.query("school") || "").trim();
  if (!school) return c.json({ error: "school is required" }, 400);

  const meta = await readiness(c.env, season);

  const base = {
    season,
    school,
    ready: meta.ready,
    latestWeek: meta.latestWeek,
  };

  if (!meta.ready) {
    return notReady(c, season, {
      ...base,
      model: [],
      ai: [],
      weeks: [],
      ...(meta.error ? { detail: meta.error } : {}),
    });
  }

  // Both sources in one statement, split in JS. Two statements would read the
  // same index range twice; the row count here is at most ~2 x 20 weeks.
  const { results } = await c.env.DB.prepare(
    `SELECT source, week, rank, conference, score, prev_rank, delta,
            wins, losses, sos_rank, reason
       FROM cfp_rankings
      WHERE season = ? AND school = ? AND source IN ('model', 'ai')
      ORDER BY week`
  )
    .bind(season, school)
    .all<any>();

  const rows = (results || []) as any[];

  if (!rows.length) {
    // Distinguish a typo'd school from a real school that has simply never been
    // ranked. `teams` is populated by the weekly teams cron long before the
    // season starts, so this check is meaningful in preseason — but if that
    // table is empty too, do not invent a 404.
    const known = await c.env.DB
      .prepare(`SELECT school FROM teams WHERE school = ? LIMIT 1`)
      .bind(school)
      .first<{ school: string }>()
      .catch(() => null);
    if (!known) {
      const anyTeams = await c.env.DB
        .prepare(`SELECT 1 AS ok FROM teams LIMIT 1`)
        .first<{ ok: number }>()
        .catch(() => null);
      if (anyTeams) return c.json({ error: "unknown school", school, season }, 404);
    }
  }

  const series: Record<Source, Array<Record<string, unknown>>> = { model: [], ai: [] };
  const weekSet = new Set<number>();
  let conference: string | null = null;

  for (const r of rows) {
    const s = String(r.source || "");
    if (!(SOURCES as readonly string[]).includes(s)) continue;
    const week = Number(r.week) || 0;
    weekSet.add(week);
    if (conference === null && r.conference) conference = String(r.conference);
    series[s as Source].push({
      week,
      rank: Number(r.rank) || 0,
      delta: intOrNull(r.delta),
      prev_rank: intOrNull(r.prev_rank),
      wins: Number(r.wins ?? 0) || 0,
      losses: Number(r.losses ?? 0) || 0,
      sos_rank: intOrNull(r.sos_rank),
      score: r2(r.score),
      reason: r.reason ?? null,
    });
  }

  const weeks = [...weekSet].sort((a, b) => a - b);
  const best = (arr: Array<Record<string, unknown>>) =>
    arr.length ? Math.min(...arr.map((x) => Number(x.rank) || 999)) : null;

  return c.json({
    ...base,
    conference,
    weeks,
    model: series.model,
    ai: series.ai,
    // Cheap summary the sparkline caption wants; computed from rows already in
    // memory, so it costs nothing extra.
    bestRank: { model: best(series.model), ai: best(series.ai) },
    ranked: rows.length > 0,
    ...(rows.length ? {} : { note: `${school} has not been ranked this season.` }),
  });
});

// ---- POST /admin/run -----------------------------------------------------
// Recompute one or both rankings. This is the expensive route: the model walks
// every completed game in FBS, and the AI side spends real money on a Workers
// AI call. So the order below is deliberate and must stay that way —
//
//   1. parse the body
//   2. check admin_key against ff_config
//   3. validate source and week
//   4. only then touch the compute
//
// Nothing before step 2 reads a cfp_ table or calls a model, so a wrong key
// costs exactly one indexed lookup on ff_config. Same key the fantasy and
// scout admin routes use, for the same reason: an open trigger lets anyone on
// the internet burn the AI budget.
cfpRoute.post("/admin/run", async (c) => {
  const b = await c.req
    .json<{ admin_key?: string; week?: number; source?: string; season?: number }>()
    .catch(() => null);

  if (!b || !(await verifyAdminKey(c.env, b.admin_key)).ok) {
    return c.json({ error: "bad organizer key" }, 403);
  }

  // "both" is a run option, not a stored source, so it is whitelisted here
  // rather than through sourceOf().
  const runSource = String(b.source ?? "both").trim().toLowerCase();
  if (!(RUN_SOURCES as readonly string[]).includes(runSource)) {
    return c.json({ error: `source must be one of: ${RUN_SOURCES.join(", ")}` }, 400);
  }

  const season =
    b.season !== undefined && Number.isFinite(Number(b.season))
      ? intIn(b.season, await seasonOf(c.env), 2000, 2100)
      : await seasonOf(c.env);

  const meta = await readiness(c.env, season);
  const { week: askedWeek } = weekOf(b.week);
  // No week given: compute the week that has actually been played. Preseason
  // that falls back to the calendar estimate, which is the only place in this
  // file the estimate is allowed to decide anything — and the response says so.
  const week = askedWeek === null ? meta.currentWeek : askedWeek;
  const weekSource = askedWeek === null ? meta.currentWeekSource : "request";

  const cfg = await cfpConfig(c.env);
  const aiEnabled = aiEnabledFrom(c.env, cfg);

  // "explain" is a third pass, not a ranking. It runs last under "both" because
  // it reads the two rankings this run just wrote.
  type RunStep = Source | "explain";
  const wanted: RunStep[] = runSource === "both"
    ? ["model", "ai", "explain"]
    : [runSource as RunStep];
  const ran: Array<Record<string, unknown>> = [];

  for (const src of wanted) {
    // Skip rather than fail: an AI outage or a switched-off flag must never
    // stop the model ranking, and "skipped" is a status cfp_runs already models.
    if ((src === "ai" || src === "explain") && !aiEnabled) {
      const why = hasAiBinding(c.env)
        ? "cfp_config.ai_enabled is off"
        : "no AI binding on this Worker";
      ran.push({ source: src, status: "skipped", reason: why, ms: 0 });
      continue;
    }

    const t0 = Date.now();
    try {
      const out: any =
        src === "model" ? await computeModelRanking(c.env, season, week)
        : src === "ai" ? await computeAiRanking(c.env, season, week)
        : await explainDisagreements(c.env, season, week);
      ran.push({
        source: src,
        status: "ok",
        ms: Date.now() - t0,
        // Whatever the compute chose to report. Passed through rather than
        // reshaped, so lib/cfp.ts can add detail without a route change.
        result: out ?? null,
      });
    } catch (e: any) {
      const message = String(e?.message || e);
      ran.push({ source: src, status: "error", ms: Date.now() - t0, error: message });
      // lib/cfp.ts logs its own failures, but a throw can escape before it gets
      // there. Record the outer truth so the run log never shows silence for a
      // run that actually happened. PK (season, week, source) makes this an
      // upsert, and a thrown error outranks whatever the lib logged first.
      await c.env.DB.prepare(
        `INSERT OR REPLACE INTO cfp_runs (season, week, source, status, model, ms, detail, done_at)
         VALUES (?, ?, ?, 'error', ?, ?, ?, ?)`
      )
        .bind(
          season,
          week,
          src,
          src === "ai" ? cfg.ai_model ?? null : null,
          Date.now() - t0,
          message.slice(0, 1000),
          Math.floor(Date.now() / 1000)
        )
        .run()
        .catch(() => null);
      // The loop continues: a failed AI run must not cancel a model run that
      // has not happened yet, and vice versa.
    }
  }

  // Read the run log back so the response reports what the DB actually
  // records, not just what this request believes it did.
  const runsRes = await c.env.DB.prepare(
    `SELECT source, status, model, ms, detail, done_at
       FROM cfp_runs WHERE season = ? AND week = ?`
  )
    .bind(season, week)
    .all<any>()
    .catch(() => null);

  const okCount = ran.filter((r) => r.status === "ok").length;

  return c.json({
    ok: okCount > 0,
    season,
    week,
    weekSource,
    requested: runSource,
    aiEnabled,
    aiModel: cfg.ai_model ?? null,
    ran,
    log: ((runsRes?.results || []) as any[]).map((r) => ({
      source: r.source ?? null,
      status: r.status ?? null,
      model: r.model ?? null,
      ms: intOrNull(r.ms),
      detail: r.detail ?? null,
      done_at: intOrNull(r.done_at),
    })),
  });
});
