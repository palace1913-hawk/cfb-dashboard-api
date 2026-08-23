/**
 * CFP Projection — committee-mimicking model, 2026 bracket, and a Workers AI
 * second opinion beside it.
 *
 * The shape of this file is deliberate and is the thing to preserve if it ever
 * gets refactored:
 *
 *   - THE SCORING CORE IS PURE. scoreTeams() and buildBracket() take plain
 *     objects and return plain objects. They never touch D1, never read
 *     `Env`, never look at the clock. Everything that makes a ranking is
 *     arithmetic over data the caller supplies, so the whole model can be
 *     unit-tested with fifteen fake teams and no database. The I/O half of
 *     this file exists only to load rows, hand them to the pure half, and
 *     write the answer back.
 *
 *   - NOTHING HERE CALLS CFBD. Every input is already in local D1 (`games`,
 *     `teams`, `poll_ranks`, `team_ratings`, `team_records` for the ranking;
 *     `ff_team_context`, `recruiting_teams` and `betting_lines` for the AI
 *     digest only), refreshed by the existing daily cron. A ranking that needed
 *     a live API call would be a ranking that fails on the one Tuesday it
 *     matters — and the three digest-only tables are read through softRows(),
 *     so a table this database does not have costs the AI a line of prompt and
 *     costs the ranking nothing.
 *
 *   - THE AI CAN NEVER CORRUPT THE MODEL. computeAiRanking() is a separate
 *     entry point, wrapped end to end, and every school name it returns is
 *     matched against the `teams` table before it can reach D1. An unmatched
 *     name is DROPPED, not inserted. If the model times out or answers with
 *     prose, the run is logged to cfp_runs with status='error' and the model
 *     ranking — already written by then — stands untouched.
 *
 *   - Worker CPU is finite. ~138 teams and a few hundred games is one cheap
 *     pass, but D1 writes go out in slices of 50 exactly like fantasy.ts and
 *     scout.ts do.
 *
 * Writes only cfp_* tables. Reads nothing it can damage.
 */

// nowSeconds() is already exported by the repo's CFBD wrapper. Imported rather
// than re-declared so every table in this database agrees on what "now" is.
// The rest of lib/cfbd.ts is deliberately unused: see the header.
import { nowSeconds } from "./cfbd";

// ---------------------------------------------------------------------------
// Conference groupings — from the `teams` table's `conference` column, spelled
// exactly as CFBD spells them. A typo here silently costs a conference its
// automatic bid, so these are constants rather than inline strings.
// ---------------------------------------------------------------------------

/** The four conferences with an automatic bid for their champion. */
export const P4_CONFERENCES = ["ACC", "Big Ten", "Big 12", "SEC"] as const;

/** The six conferences that share ONE automatic bid, via their best team. */
export const G6_CONFERENCES = [
  "American Athletic", "Sun Belt", "Mid-American",
  "Conference USA", "Mountain West", "Pac-12",
] as const;

/** Notre Dame's home. At-large eligible, no automatic bid, no championship bonus. */
export const INDEPENDENTS = "FBS Independents";

const P4_SET: ReadonlySet<string> = new Set(P4_CONFERENCES);
const G6_SET: ReadonlySet<string> = new Set(G6_CONFERENCES);

export function isPowerFour(conference: string | null | undefined): boolean {
  return !!conference && P4_SET.has(conference);
}
export function isGroupOfSix(conference: string | null | undefined): boolean {
  return !!conference && G6_SET.has(conference);
}

/** The existing code writes D1 in slices of 50. Match it. */
const D1_CHUNK = 50;

/** Regular season only, matching scout.ts. Bowls are not part of a projection. */
const SEASON_TYPE = "regular";

/** team_ratings.system values, lowercase, verified against the live database. */
const SP_SYSTEM = "sp";
const FPI_SYSTEM = "fpi";

// ---------------------------------------------------------------------------
// Weights.
//
// Everything below is a judgement call, and every one of them is written down
// with its reasoning in CFP-MODEL-NOTES.md. The rule I held to: each number
// has to be defensible in one sentence, because the page prints a reason per
// team and a weight nobody can explain produces a reason nobody believes.
//
// The seven values the committee-facing tunables control (decay, margin cap,
// road bonus, quality win, bad loss, AI model, AI on/off) live in `cfp_config`
// and arrive as CfpConfig. The rest are structural and live here.
// ---------------------------------------------------------------------------
const W = {
  /** Points per place in the preseason Coaches Poll: #1 = 25, #25 = 1, unranked = 0. */
  PRESEASON_SCALE: 1.0,

  /** Ceiling of the ratings term at week 0, in the same units as everything else. */
  RATING_MAX: 30,
  /** Weeks over which the ratings term decays toward its floor. */
  RATING_DECAY: 10,
  /**
   * The ratings term never reaches zero, unlike the preseason term. The
   * committee never stops caring who is actually good — it just stops leading
   * with it. 0.35 keeps SP+/FPI worth ~10 points in December, about one win.
   */
  RATING_FLOOR: 0.35,

  /** Credit for a win against a perfectly average opponent, before bonuses. */
  WIN_BASE: 8,
  /** A win over the worst team alive is still worth this fraction of WIN_BASE. */
  WIN_FLOOR_FRACTION: 0.35,

  /** Points per point of (capped) winning margin. 21 * 0.12 = 2.52 at the cap. */
  MARGIN_SCALE: 0.12,
  /** Losing margin counts half: the committee notices a blowout, but not much. */
  LOSS_MARGIN_SCALE: 0.06,

  /** The minimum sting of any loss, including losing to the best team in the country. */
  LOSS_FLOOR: 1.5,
  /** Power rank at which a loss costs the full `bad_loss`. Spec: "outside the top 60". */
  BAD_LOSS_RANK: 60,
  /** Curve on the loss penalty between LOSS_FLOOR and bad_loss. >1 = mid-tier losses stay cheap. */
  LOSS_EXP: 1.25,
  /** A loss to a non-FBS opponent is worse than any loss inside the classification. */
  FCS_LOSS_MULT: 1.15,
  /** Losing away from home is a little more forgivable. Neutral sites get no relief. */
  ROAD_LOSS_RELIEF: 0.9,

  /** Power rank at or above which a win earns the `quality_win` bonus. */
  QUALITY_WIN_RANK: 25,

  /** Ceiling of the strength-of-schedule term (best schedule in the country). */
  SOS_MAX: 8,

  /** Conference championship bonuses, applied only from CHAMP_BONUS_FROM_WEEK on. */
  CHAMP_BONUS_P4: 3.0,
  CHAMP_BONUS_G6: 1.5,
  CHAMP_BONUS_FROM_WEEK: 12,

  /**
   * Head-to-head override window. If A beat B and they land within this many
   * composite points of each other, A is moved above B. Wide enough to catch
   * the cases people actually shout about, narrow enough that a 12-point gap
   * built over three months is not undone by one September afternoon.
   */
  H2H_GAP: 3.0,
  /** How far back up the order the override looks. Bounded so this stays O(n). */
  H2H_LOOKBACK: 6,
  /** Passes over the list. Bounded because A>B>C>A cycles exist and must terminate. */
  H2H_PASSES: 3,

  /**
   * How much a team's own record is allowed to move the OPPONENT-QUALITY
   * yardstick (not its own score). Ratings alone say Alabama is good in
   * October regardless of a 4-4 record; the committee disagrees.
   */
  RECORD_NUDGE: 6,
  RECORD_NUDGE_WEEKS: 6,

  /**
   * Share of the power rating taken by opponent-adjusted efficiency when it is
   * available. SP+ and FPI are already opponent-adjusted, so this is a third
   * opinion rather than a correction — kept deliberately smaller than either.
   * With all three present the split is 0.5 SP+ / 0.3 FPI / 0.2 adjusted.
   */
  ADV_WEIGHT: 0.2,
  /** Minimum teams carrying advNet before it is trusted enough to rescale. */
  ADV_MIN_TEAMS: 20,
} as const;

/** Ranks 13..17 make the bubble strip. */
const BUBBLE_SIZE = 5;

/**
 * How many teams the AI digest describes. The whole top 25 comes from these.
 *
 * WAS 60, AND WAS NEVER MEASURED. Now it has been: with 12 results a team and
 * every context field present — the late-November worst case — 60 teams built
 * a prompt of ~30,500 characters, which is ~12,300 tokens on a pessimistic
 * count (letters at 4.5 chars/token, digit groups at 2) and ~7,600 on a naive
 * chars/4 one. Against a 24,000-token window with 2,600 reserved for the reply
 * that is closer to the ceiling than anything should sit, so the team count
 * came down rather than the per-team detail: 50 teams is ~10,300 tokens
 * pessimistic, and 50 is still twice as many as the model has to rank.
 *
 * The trade is deliberate and this way round. Teams 51-60 by rating are teams
 * nobody puts in a top 25; a team dropped from the digest costs a candidate
 * that was not going to be picked, whereas a field dropped from a team costs
 * the model the reason to pick correctly among the ones that were.
 */
const AI_DIGEST_TEAMS = 50;

/** Results listed per team in the AI digest, most recent first. */
const AI_DIGEST_RESULTS = 12;

/** Hard stop on the Workers AI call. A slow model must not eat the invocation. */
const AI_TIMEOUT_MS = 45_000;

/** Reasons are printed in a table cell. Anything longer is a paragraph. */
const REASON_MAX = 240;

// ---------------------------------------------------------------------------
// Types — the pure core's contract. A test suite is written against these, so
// they are plain data throughout: no D1 types, no Hono types, no classes.
// ---------------------------------------------------------------------------

/** Tunables from `cfp_config`, already parsed. Defaults in DEFAULT_CFP_CONFIG. */
export interface CfpConfig {
  /** Weeks over which the preseason poll fades to nothing. */
  preseasonDecay: number;
  /** Margin of victory credited, capped. 70-0 is worth what 28-7 is worth. */
  marginCap: number;
  /** Added to a win earned away from home (neutral sites get nothing). */
  roadBonus: number;
  /** Added to a win over a top-25 team. */
  qualityWin: number;
  /** Cost of a loss to a team outside the top 60. */
  badLoss: number;
  /** Workers AI model id. */
  aiModel: string;
  /** Whether the AI ranking runs at all. */
  aiEnabled: boolean;
}

export const DEFAULT_CFP_CONFIG: CfpConfig = {
  preseasonDecay: 5,
  marginCap: 21,
  roadBonus: 2.0,
  qualityWin: 6.0,
  badLoss: 9.0,
  aiModel: "@cf/meta/llama-3.1-8b-instruct-fast",
  aiEnabled: true,
};

/** One FBS team, as the pure core wants it. */
export interface TeamInput {
  school: string;
  conference: string | null;
  /**
   * Rank in the week-1 (preseason) Coaches Poll, or null for unranked.
   * This is the anchor, not the current poll — the current poll would make the
   * model a lagging copy of somebody else's opinion.
   */
  preseasonRank?: number | null;
  /** Overall SP+ rating. Higher is better. */
  sp?: number | null;
  /** SP+ offensive rating. Higher is better. Carried for the AI digest. */
  spOffense?: number | null;
  /** SP+ defensive rating. LOWER IS A BETTER DEFENCE. Carried for the AI digest. */
  spDefense?: number | null;
  /** SP+ national ranking, 1 = best. */
  spRank?: number | null;
  /** FPI rating. Higher is better. */
  fpi?: number | null;
  fpiRank?: number | null;
  /**
   * Opponent-adjusted net efficiency: offensive PPA minus defensive PPA
   * allowed, from CFBD /stats/season/advanced. Higher is better. Roughly
   * -0.6..+0.6, i.e. two orders of magnitude smaller than SP+, so it is
   * rescaled onto the SP+ distribution before being blended — see
   * advScaleFactors(). Null when the advanced-stats cron has not run.
   */
  advNet?: number | null;
  /**
   * Record fallback ONLY. scoreTeams() computes wins/losses from `games`, so
   * the résumé and the printed record can never disagree; these are used only
   * for a team with no completed games in the supplied game list.
   */
  wins?: number;
  losses?: number;
  confWins?: number;
  confLosses?: number;
}

/** One game. Only completed games with two scores are scored. */
export interface GameInput {
  week: number;
  homeTeam: string;
  homePoints: number | null;
  awayTeam: string;
  awayPoints: number | null;
  neutralSite?: boolean;
  conferenceGame?: boolean;
  completed?: boolean;
}

/** A conference champion, real or projected. */
export interface ChampionPick {
  conference: string;
  school: string;
  /** true = nobody has played the championship game yet; this is the top team. */
  projected: boolean;
}

/** Previous week's ranking for the same source, for `delta`. */
export interface PrevRank {
  school: string;
  rank: number;
}

export interface ScoreTeamsInput {
  season: number;
  week: number;
  teams: TeamInput[];
  games: GameInput[];
  config?: Partial<CfpConfig>;
  /** Same source, previous week. Omitted in week 1 — delta comes out null. */
  previous?: PrevRank[];
  /** Known or projected champions. Only used from W.CHAMP_BONUS_FROM_WEEK on. */
  champions?: ChampionPick[];
  /**
   * Override the derived count of weeks with completed games. Tests use it to
   * pin the decay curve; production never sets it.
   */
  weeksPlayed?: number;
}

/** Every term that went into a team's number, so a reason can be built from it. */
export interface ScoreComponents {
  preseason: number;
  preseasonWeight: number;
  resume: number;
  sos: number;
  rating: number;
  championship: number;
}

export interface ScoredTeam {
  school: string;
  conference: string | null;
  rank: number;
  score: number;
  wins: number;
  losses: number;
  /** 1 = toughest schedule played so far. null before anybody plays. */
  sosRank: number | null;
  /** Mean opponent percentile (0-100) over completed games. */
  sosAvg: number | null;
  /** Rank on the opponent-quality yardstick — NOT the published rank. */
  powerRank: number;
  prevRank: number | null;
  /** prev_rank - rank. Positive = moved up. null when there is no previous week. */
  delta: number | null;
  reason: string;
  components: ScoreComponents;
}

export interface ScoreResult {
  season: number;
  week: number;
  /** Distinct weeks with at least one completed game. 0 in the preseason. */
  weeksPlayed: number;
  /** Highest week with a completed game — what "this week" means in a reason. */
  lastPlayedWeek: number | null;
  /** Every FBS team supplied, ranked 1..N. */
  teams: ScoredTeam[];
  /** The published ranking. */
  top25: ScoredTeam[];
  champions: ChampionPick[];
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const nowSec = nowSeconds;

function num(v: any, fallback = 0): number {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : fallback;
}

function nullableNum(v: any): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function round2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

/** One decimal. Spreads and scoring margins are quoted to a tenth, not a hundredth. */
function round1(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

/**
 * A signed number for the digest: `+8.4`, `-3.0`, `0.0`.
 *
 * The sign is always printed because every number it is used on is a
 * DIRECTION — a spread, a scoring margin — and "8.4" without a sign reads as
 * "favoured by 8.4" to one reader and "underdog by 8.4" to the next.
 */
function signed1(v: number): string {
  const n = round1(v);
  return n > 0 ? `+${n.toFixed(1)}` : n.toFixed(1);
}

/** 1st, 2nd, 3rd, 4th, 11th, 21st. Used in every printed reason. */
export function ordinal(n: number): string {
  const v = Math.abs(Math.round(n));
  const mod100 = v % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${v}th`;
  switch (v % 10) {
    case 1: return `${v}st`;
    case 2: return `${v}nd`;
    case 3: return `${v}rd`;
    default: return `${v}th`;
  }
}

/**
 * Margin capping, exported because it is the single most-argued number in the
 * model. `margin_cap` (default 21) is the point past which running up the
 * score stops earning anything: 70-0 and 28-7 credit identically.
 */
export function cappedMargin(margin: number, cap: number): number {
  const m = Math.abs(num(margin));
  const c = Math.max(0, num(cap, DEFAULT_CFP_CONFIG.marginCap));
  return Math.min(m, c);
}

/**
 * Percentile of a 1-based rank inside a field of n. Rank 1 -> 100, rank n -> 0.
 * Everything quality-shaped in this file is derived from a rank rather than a
 * raw rating so that the same arithmetic works whether SP+ is present or not.
 */
export function rankPercentile(rank: number, n: number): number {
  if (!Number.isFinite(rank) || n <= 1) return 50;
  return clamp((100 * (n - rank)) / (n - 1), 0, 100);
}

function mergeConfig(partial?: Partial<CfpConfig>): CfpConfig {
  const c: CfpConfig = { ...DEFAULT_CFP_CONFIG, ...(partial || {}) };
  // A zero decay would divide by zero; a negative cap would pay teams to lose.
  c.preseasonDecay = Math.max(1, num(c.preseasonDecay, DEFAULT_CFP_CONFIG.preseasonDecay));
  c.marginCap = Math.max(0, num(c.marginCap, DEFAULT_CFP_CONFIG.marginCap));
  c.roadBonus = num(c.roadBonus, DEFAULT_CFP_CONFIG.roadBonus);
  c.qualityWin = num(c.qualityWin, DEFAULT_CFP_CONFIG.qualityWin);
  c.badLoss = Math.max(0, num(c.badLoss, DEFAULT_CFP_CONFIG.badLoss));
  if (!c.aiModel) c.aiModel = DEFAULT_CFP_CONFIG.aiModel;
  return c;
}

/** Completed, both scores present, not a tie. CFB has overtime; a tie is bad data. */
function isScored(g: GameInput): boolean {
  if (g.completed === false) return false;
  const h = nullableNum(g.homePoints), a = nullableNum(g.awayPoints);
  if (h === null || a === null) return false;
  return h !== a;
}

// ===========================================================================
// PURE CORE — 1. Opponent quality
// ===========================================================================

/** The opponent-quality yardstick for one team. */
export interface PowerEntry {
  school: string;
  rating: number;
  /** 1 = best team in the field. */
  rank: number;
  /** 100 = best team in the field, 0 = worst. */
  pct: number;
}

/**
 * The yardstick every résumé is measured against.
 *
 * WHY IT IS NOT THE MODEL'S OWN SCORE: making opponent quality a function of
 * the composite score makes the model recursive — A's score depends on B's,
 * which depends on A's — and recursive rating systems need iteration to
 * converge, which costs CPU and produces a number nobody can explain in one
 * sentence. Instead opponent quality comes from the ratings systems (SP+ and
 * FPI, which are already opponent-adjusted by people who do this full time),
 * nudged by the opponent's own record as the season goes on.
 *
 * Order of preference, so a missing ratings cron degrades instead of breaking:
 *   1. 0.6 * SP+  +  0.4 * FPI   (both present)
 *   2. whichever one is present
 *   3. the preseason poll, mapped onto roughly the same scale
 *   4. a below-average constant
 */
export interface AdvScale {
  advMean: number;
  advSd: number;
  spMean: number;
  spSd: number;
}

/**
 * Statistics needed to express adjusted net efficiency in SP+ units.
 *
 * PPA lives on roughly -0.6..+0.6 and SP+ on roughly -30..+30. Adding them
 * directly would make the adjusted term worth about one fiftieth of what the
 * weight claims, which is the kind of bug that looks like it works. Instead
 * the adjusted figure is standardised against its own field and re-expressed
 * on the SP+ distribution, so a team one standard deviation above average in
 * adjusted efficiency contributes exactly as much as a team one standard
 * deviation above average in SP+.
 *
 * Returns null when too few teams carry either figure to compute a spread —
 * in which case the blend falls back to SP+/FPI exactly as before.
 */
export function advScaleFactors(teams: TeamInput[]): AdvScale | null {
  const advs: number[] = [];
  const sps: number[] = [];
  for (const t of teams) {
    const a = nullableNum(t.advNet);
    if (a !== null) advs.push(a);
    const sp = nullableNum(t.sp);
    if (sp !== null) sps.push(sp);
  }
  if (advs.length < W.ADV_MIN_TEAMS || sps.length < W.ADV_MIN_TEAMS) return null;
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = (xs: number[], m: number) =>
    Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / xs.length);
  const advMean = mean(advs);
  const advSd = sd(advs, advMean);
  const spMean = mean(sps);
  const spSd = sd(sps, spMean);
  // A zero spread would divide by zero. A NEAR-zero one is worse: it survives
  // a `> 0` check and then multiplies every rounding error in the field into a
  // rating swing of thousands. Both mean the same thing — the metric separates
  // nobody — so both are rejected. The floor sits far below any real spread
  // (PPA separates teams by ~0.1, SP+ by ~10).
  const SD_FLOOR = 1e-9;
  if (!(advSd > SD_FLOOR) || !(spSd > SD_FLOOR)) return null;
  return { advMean, advSd, spMean, spSd };
}

/** Express one advNet value in SP+ units. Null in, null out. */
export function advOnSpScale(advNet: number | null, scale: AdvScale | null): number | null {
  if (advNet === null || scale === null) return null;
  return scale.spMean + ((advNet - scale.advMean) / scale.advSd) * scale.spSd;
}

export function computePowerRatings(teams: TeamInput[], weeksPlayed: number): Map<string, PowerEntry> {
  const raw: Array<{ school: string; rating: number }> = [];
  const scale = advScaleFactors(teams);

  for (const t of teams) {
    const school = String(t?.school || "").trim();
    if (!school) continue;
    const sp = nullableNum(t.sp);
    const fpi = nullableNum(t.fpi);
    const adv = advOnSpScale(nullableNum(t.advNet), scale);

    let rating: number;
    if (sp !== null && fpi !== null && adv !== null) {
      // 0.6/0.4 held the SP+:FPI ratio before adjusted efficiency existed;
      // ADV_WEIGHT is carved out of the pair proportionally so their relative
      // standing is untouched by the new term.
      const rest = 1 - W.ADV_WEIGHT;
      rating = rest * (0.6 * sp + 0.4 * fpi) + W.ADV_WEIGHT * adv;
    } else if (sp !== null && fpi !== null) rating = 0.6 * sp + 0.4 * fpi;
    else if (sp !== null && adv !== null) rating = (1 - W.ADV_WEIGHT) * sp + W.ADV_WEIGHT * adv;
    else if (sp !== null) rating = sp;
    else if (fpi !== null && adv !== null) rating = (1 - W.ADV_WEIGHT) * fpi + W.ADV_WEIGHT * adv;
    else if (fpi !== null) rating = fpi;
    else if (adv !== null) rating = adv;
    else if (t.preseasonRank) rating = (26 - num(t.preseasonRank)) * 0.8 - 8;
    else rating = -8;

    // Record nudge. A ratings system will call a 4-4 blue blood the ninth-best
    // team in the country all October; the committee will not, and neither
    // will anyone reading a reason that says "beat the 9th-best team (4-4)".
    const g = num(t.wins) + num(t.losses);
    if (g > 0 && weeksPlayed > 0) {
      const winPct = num(t.wins) / g;
      rating += W.RECORD_NUDGE * (winPct - 0.5) * Math.min(1, weeksPlayed / W.RECORD_NUDGE_WEEKS);
    }

    raw.push({ school, rating });
  }

  // Ties broken by name so the ranking is deterministic run to run — a rank
  // that flickers between two equal teams would show up as phantom deltas.
  raw.sort((a, b) => b.rating - a.rating || a.school.localeCompare(b.school));

  const n = raw.length;
  const out = new Map<string, PowerEntry>();
  raw.forEach((r, i) => {
    const rank = i + 1;
    out.set(r.school, { school: r.school, rating: r.rating, rank, pct: rankPercentile(rank, n) });
  });
  return out;
}

// ===========================================================================
// PURE CORE — 2. Head-to-head
// ===========================================================================

/** Winner-keyed head-to-head index. `beat.get("A")` is everybody A has beaten. */
export interface H2HIndex {
  beat: Map<string, Set<string>>;
}

function h2hKey(s: string): string {
  return String(s || "").trim().toLowerCase();
}

/** Build the head-to-head index from completed games. Pure. */
export function buildHeadToHead(games: GameInput[]): H2HIndex {
  const beat = new Map<string, Set<string>>();
  for (const g of games || []) {
    if (!isScored(g)) continue;
    const homeWon = num(g.homePoints) > num(g.awayPoints);
    const winner = h2hKey(homeWon ? g.homeTeam : g.awayTeam);
    const loser = h2hKey(homeWon ? g.awayTeam : g.homeTeam);
    if (!winner || !loser) continue;
    let s = beat.get(winner);
    if (!s) { s = new Set<string>(); beat.set(winner, s); }
    s.add(loser);
  }
  return { beat };
}

/**
 * Who won when these two played? Returns 'a', 'b' or null (never played, or
 * they split a home-and-home — which does not happen in one FBS season, but
 * if it ever does the honest answer is "head-to-head settles nothing").
 */
export function headToHeadWinner(h2h: H2HIndex, a: string, b: string): "a" | "b" | null {
  const ka = h2hKey(a), kb = h2hKey(b);
  const aBeatB = h2h.beat.get(ka)?.has(kb) === true;
  const bBeatA = h2h.beat.get(kb)?.has(ka) === true;
  if (aBeatB && !bBeatA) return "a";
  if (bBeatA && !aBeatB) return "b";
  return null;
}

/**
 * The head-to-head override, applied last, exactly as the committee describes
 * doing it: if A beat B and the two are close, A goes above B.
 *
 * "Close" is W.H2H_GAP composite points. Without that guard one September win
 * would outrank three months of everything else, which is not what the
 * committee does either — they invoke head-to-head to break a near-tie, not to
 * overturn a gap.
 *
 * TERMINATION: rock-paper-scissors triples exist in real seasons (A beat B,
 * B beat C, C beat A, all within a point). There is no ordering that satisfies
 * all three, so this is bounded at W.H2H_PASSES passes with a W.H2H_LOOKBACK
 * window rather than looped until stable. Bounded, deterministic, and it
 * leaves the cycle resolved by score — which is the only defensible answer.
 *
 * Mutates nothing: returns a new array.
 */
export function applyHeadToHead<T extends { school: string; score: number }>(
  ordered: T[],
  h2h: H2HIndex,
  gap: number = W.H2H_GAP,
  lookback: number = W.H2H_LOOKBACK,
): { ordered: T[]; moves: Array<{ school: string; over: string }> } {
  const list = ordered.slice();
  const moves: Array<{ school: string; over: string }> = [];

  for (let pass = 0; pass < W.H2H_PASSES; pass++) {
    let moved = false;
    for (let i = 1; i < list.length; i++) {
      const lower = list[i];
      // Find the HIGHEST team inside the window that this team beat and is
      // close enough to. Jumping straight to the highest one avoids doing the
      // same promotion three times in three passes.
      let target = -1;
      const from = Math.max(0, i - lookback);
      for (let j = from; j < i; j++) {
        const upper = list[j];
        if (Math.abs(upper.score - lower.score) > gap) continue;
        if (headToHeadWinner(h2h, lower.school, upper.school) === "a") { target = j; break; }
      }
      if (target < 0) continue;
      const over = list[target].school;
      list.splice(i, 1);
      list.splice(target, 0, lower);
      moves.push({ school: lower.school, over });
      moved = true;
    }
    if (!moved) break;
  }

  return { ordered: list, moves };
}

// ===========================================================================
// PURE CORE — 3. Résumé arithmetic
// ===========================================================================

/**
 * Credit for one win, before margin, road and quality-win bonuses.
 * Beating the best team in the country is worth WIN_BASE; beating the worst is
 * worth 35% of it. Nobody gets nothing for winning a football game.
 */
export function winCredit(oppPct: number, base: number = W.WIN_BASE): number {
  const f = W.WIN_FLOOR_FRACTION + (1 - W.WIN_FLOOR_FRACTION) * (clamp(num(oppPct), 0, 100) / 100);
  return base * f;
}

/**
 * Cost of one loss. THIS ASYMMETRY IS THE MODEL.
 *
 * A win's value rises smoothly with opponent quality. A loss's cost falls
 * *sharply* with it: losing to the #1 team costs W.LOSS_FLOOR (1.5 — a nick),
 * losing to anyone outside the top W.BAD_LOSS_RANK (60) costs the full
 * `bad_loss` (9), and the curve between them is convex so that losing to the
 * 25th-best team is still cheap. That is the single most committee-like
 * behaviour available: they will forgive a loss at Georgia forever and never
 * forgive one at home to a 5-7 team.
 *
 * `oppRank` is the power rank, 1 = best. Pass null for a non-FBS opponent.
 */
export function lossPenalty(oppRank: number | null, badLoss: number = DEFAULT_CFP_CONFIG.badLoss): number {
  const bad = Math.max(0, num(badLoss, DEFAULT_CFP_CONFIG.badLoss));
  // Not in the FBS field at all: worse than any loss inside it.
  if (oppRank === null || !Number.isFinite(oppRank)) return bad * W.FCS_LOSS_MULT;
  const span = Math.max(1, W.BAD_LOSS_RANK - 1);
  const factor = Math.pow(clamp((oppRank - 1) / span, 0, 1), W.LOSS_EXP);
  return W.LOSS_FLOOR + (bad - W.LOSS_FLOOR) * factor;
}

/** One scored game from one team's point of view. Used for both résumé and reasons. */
export interface TeamGame {
  week: number;
  opponent: string;
  /** null when the opponent is not in the FBS field supplied. */
  oppRank: number | null;
  oppPct: number;
  won: boolean;
  pointsFor: number;
  pointsAgainst: number;
  margin: number;
  /** 'home' | 'away' | 'neutral' */
  site: "home" | "away" | "neutral";
  conferenceGame: boolean;
  /** Signed contribution to the résumé term, for the reason line. */
  value: number;
}

/**
 * Every completed game, split out per team. One pass over the game list, so a
 * few hundred games is a few hundred iterations, not a few hundred squared.
 */
function splitGamesByTeam(
  games: GameInput[],
  power: Map<string, PowerEntry>,
  cfg: CfpConfig,
): Map<string, TeamGame[]> {
  const byTeam = new Map<string, TeamGame[]>();

  const push = (team: string, tg: TeamGame) => {
    const key = String(team || "").trim();
    if (!key) return;
    let arr = byTeam.get(key);
    if (!arr) { arr = []; byTeam.set(key, arr); }
    arr.push(tg);
  };

  for (const g of games || []) {
    if (!isScored(g)) continue;
    const hp = num(g.homePoints), ap = num(g.awayPoints);
    const neutral = !!g.neutralSite;
    const home = String(g.homeTeam || "").trim();
    const away = String(g.awayTeam || "").trim();
    if (!home || !away) continue;
    const week = num(g.week);
    const conf = !!g.conferenceGame;
    const margin = Math.abs(hp - ap);

    const forHome: TeamGame = {
      week, opponent: away,
      oppRank: power.get(away)?.rank ?? null,
      oppPct: power.get(away)?.pct ?? 0,
      won: hp > ap, pointsFor: hp, pointsAgainst: ap, margin,
      site: neutral ? "neutral" : "home", conferenceGame: conf, value: 0,
    };
    const forAway: TeamGame = {
      week, opponent: home,
      oppRank: power.get(home)?.rank ?? null,
      oppPct: power.get(home)?.pct ?? 0,
      won: ap > hp, pointsFor: ap, pointsAgainst: hp, margin,
      site: neutral ? "neutral" : "away", conferenceGame: conf, value: 0,
    };

    forHome.value = gameValue(forHome, cfg);
    forAway.value = gameValue(forAway, cfg);
    push(home, forHome);
    push(away, forAway);
  }

  return byTeam;
}

/** The signed résumé contribution of one game to the team that played it. */
export function gameValue(tg: TeamGame, cfg: CfpConfig): number {
  const capped = cappedMargin(tg.margin, cfg.marginCap);
  if (tg.won) {
    let v = winCredit(tg.oppPct);
    if (tg.oppRank !== null && tg.oppRank <= W.QUALITY_WIN_RANK) v += cfg.qualityWin;
    if (tg.site === "away") v += cfg.roadBonus;
    v += W.MARGIN_SCALE * capped;
    return v;
  }
  let p = lossPenalty(tg.oppRank, cfg.badLoss);
  p += W.LOSS_MARGIN_SCALE * capped;
  if (tg.site === "away") p *= W.ROAD_LOSS_RELIEF;
  return -p;
}

/**
 * Strength of schedule: the mean opponent percentile over games actually
 * played, ranked 1 = toughest. The committee names SoS as its first
 * tiebreaker, so this is stored on every row rather than folded invisibly
 * into the composite.
 *
 * Teams with no completed games get sosRank null, not 138th — an unplayed
 * schedule is unknown, not easy.
 */
export function computeSosRanks(
  byTeam: Map<string, TeamGame[]>,
  schools: string[],
): Map<string, { avg: number | null; rank: number | null }> {
  const avgs: Array<{ school: string; avg: number }> = [];
  const out = new Map<string, { avg: number | null; rank: number | null }>();

  for (const school of schools) {
    const gs = byTeam.get(school) || [];
    if (!gs.length) { out.set(school, { avg: null, rank: null }); continue; }
    const avg = gs.reduce((s, g) => s + g.oppPct, 0) / gs.length;
    avgs.push({ school, avg });
  }

  avgs.sort((a, b) => b.avg - a.avg || a.school.localeCompare(b.school));
  avgs.forEach((a, i) => out.set(a.school, { avg: round2(a.avg), rank: i + 1 }));
  return out;
}

// ===========================================================================
// PURE CORE — 4. scoreTeams()
// ===========================================================================

/**
 * The whole model, as one pure function.
 *
 *   score = preseason_weight * preseason_score
 *         + resume_score
 *         + sos_score
 *         + rating_score
 *         + championship_bonus
 *
 * then ordered, then the head-to-head override, then reasons.
 *
 * No D1, no env, no Date. Everything it needs is in `input`. Give it fifteen
 * fake teams and six fake games and it produces a full ranking — which is the
 * point: this is where the bugs would be silent, so this is what gets tested.
 */
export function scoreTeams(input: ScoreTeamsInput): ScoreResult {
  const cfg = mergeConfig(input.config);
  const season = num(input.season);
  const week = num(input.week);
  const teams = (input.teams || []).filter(t => t && String(t.school || "").trim());
  const games = (input.games || []).filter(g => isScored(g));

  // --- how far into the season are we? ------------------------------------
  // weeksPlayed drives both decay curves, so it is derived from the DATA, not
  // from the calendar: a week with no completed games has not been played,
  // whatever the date says. Week 0 / preseason falls out of this naturally.
  const playedWeeks = new Set<number>();
  let lastPlayedWeek: number | null = null;
  for (const g of games) {
    const w = num(g.week);
    playedWeeks.add(w);
    if (lastPlayedWeek === null || w > lastPlayedWeek) lastPlayedWeek = w;
  }
  const weeksPlayed = input.weeksPlayed !== undefined ? num(input.weeksPlayed) : playedWeeks.size;

  // --- opponent-quality yardstick -----------------------------------------
  const power = computePowerRatings(teams, weeksPlayed);
  const byTeam = splitGamesByTeam(games, power, cfg);
  const schools = teams.map(t => String(t.school).trim());
  const sos = computeSosRanks(byTeam, schools);
  const fieldSize = schools.length;

  // --- champions ----------------------------------------------------------
  const champions = (input.champions || []).filter(c => c && c.school && c.conference);
  const champByTeam = new Map<string, ChampionPick>();
  for (const c of champions) champByTeam.set(String(c.school).trim(), c);

  // --- decay curves -------------------------------------------------------
  // Preseason goes to exactly zero and stays there; ratings decay toward a
  // floor. They are deliberately NOT the same curve — see CFP-MODEL-NOTES.md.
  const preseasonWeight = Math.max(0, 1 - weeksPlayed / cfg.preseasonDecay);
  const ratingWeight = Math.max(W.RATING_FLOOR, 1 - weeksPlayed / W.RATING_DECAY);

  const prevByTeam = new Map<string, number>();
  for (const p of input.previous || []) {
    if (p && p.school) prevByTeam.set(String(p.school).trim(), num(p.rank));
  }

  // --- the composite ------------------------------------------------------
  interface Working extends ScoredTeam { games: TeamGame[]; h2hOver: string | null; }
  const working: Working[] = [];

  for (const t of teams) {
    const school = String(t.school).trim();
    const gs = byTeam.get(school) || [];
    const p = power.get(school);

    // Record comes from the games we actually scored, so the printed record
    // and the résumé can never disagree. team_records is a fallback only.
    const wins = gs.length ? gs.filter(g => g.won).length : num(t.wins);
    const losses = gs.length ? gs.filter(g => !g.won).length : num(t.losses);

    const preseasonScore = t.preseasonRank ? Math.max(0, 26 - num(t.preseasonRank)) * W.PRESEASON_SCALE : 0;
    const preseason = preseasonWeight * preseasonScore;

    const resume = gs.reduce((s, g) => s + g.value, 0);

    const s = sos.get(school);
    const sosScore = s && s.rank ? W.SOS_MAX * (rankPercentile(s.rank, fieldSize) / 100) : 0;

    const rating = p ? W.RATING_MAX * ratingWeight * (p.pct / 100) : 0;

    // Championship bonus applies only in the final weeks. Before that, every
    // conference leader would carry it and it would say nothing.
    let championship = 0;
    if (weeksPlayed >= W.CHAMP_BONUS_FROM_WEEK && champByTeam.has(school)) {
      const c = champByTeam.get(school)!;
      championship = isPowerFour(c.conference) ? W.CHAMP_BONUS_P4
                   : isGroupOfSix(c.conference) ? W.CHAMP_BONUS_G6
                   : 0;
    }

    const score = preseason + resume + sosScore + rating + championship;

    working.push({
      school,
      conference: t.conference ?? null,
      rank: 0,
      score: round2(score),
      wins, losses,
      sosRank: s?.rank ?? null,
      sosAvg: s?.avg ?? null,
      powerRank: p?.rank ?? fieldSize,
      prevRank: prevByTeam.has(school) ? prevByTeam.get(school)! : null,
      delta: null,
      reason: "",
      components: {
        preseason: round2(preseason),
        preseasonWeight: round2(preseasonWeight),
        resume: round2(resume),
        sos: round2(sosScore),
        rating: round2(rating),
        championship: round2(championship),
      },
      games: gs,
      h2hOver: null,
    });
  }

  // --- order --------------------------------------------------------------
  // Ties break by: SoS rank, then fewer losses, then rating, then name. Name
  // last so the order is deterministic — two genuinely identical teams must
  // not swap places week to week and print phantom deltas.
  working.sort((a, b) =>
    b.score - a.score ||
    (a.sosRank ?? 9_999) - (b.sosRank ?? 9_999) ||
    a.losses - b.losses ||
    a.powerRank - b.powerRank ||
    a.school.localeCompare(b.school)
  );

  // --- head-to-head, applied last -----------------------------------------
  const h2h = buildHeadToHead(games);
  const { ordered, moves } = applyHeadToHead(working, h2h, W.H2H_GAP, W.H2H_LOOKBACK);
  for (const m of moves) {
    const t = ordered.find(x => x.school === m.school);
    // Keep only the highest team a promotion cleared — that is the one worth
    // printing, and it is the last move recorded for that team.
    if (t) t.h2hOver = m.over;
  }

  ordered.forEach((t, i) => {
    t.rank = i + 1;
    t.delta = t.prevRank === null ? null : t.prevRank - t.rank;
  });

  // --- reasons, built once the ranks are final ----------------------------
  const rankBySchool = new Map<string, number>();
  for (const t of ordered) rankBySchool.set(t.school, t.rank);
  for (const t of ordered) {
    t.reason = buildReason(t, {
      weeksPlayed, lastPlayedWeek, rankBySchool, power,
      preseasonRank: teams.find(x => String(x.school).trim() === t.school)?.preseasonRank ?? null,
      spRank: teams.find(x => String(x.school).trim() === t.school)?.spRank ?? null,
      champion: champByTeam.get(t.school) || null,
      cfg,
    });
  }

  const result: ScoredTeam[] = ordered.map(({ games: _g, h2hOver: _h, ...rest }) => rest);
  return {
    season, week, weeksPlayed, lastPlayedWeek,
    teams: result,
    top25: result.slice(0, 25),
    champions,
  };
}

// ---------------------------------------------------------------------------
// Reasons
//
// Every ranked team gets one line a person can read, and it has to say what
// ACTUALLY moved them this week — not a restatement of their record. The order
// of clauses is: what happened, then the schedule, then the movement. That is
// the order a person asks the questions in.
// ---------------------------------------------------------------------------

interface ReasonCtx {
  weeksPlayed: number;
  lastPlayedWeek: number | null;
  rankBySchool: Map<string, number>;
  power: Map<string, PowerEntry>;
  preseasonRank: number | null;
  spRank: number | null;
  champion: ChampionPick | null;
  cfg: CfpConfig;
}

/** "#7 Miami", "Vanderbilt (81st)", "Mercer (FCS)" — however the reader needs it. */
function opponentLabel(school: string, ctx: ReasonCtx): string {
  const rank = ctx.rankBySchool.get(school);
  if (rank && rank <= 25) return `#${rank} ${school}`;
  const p = ctx.power.get(school);
  if (!p) return `${school} (FCS)`;
  return `${school} (${ordinal(p.rank)})`;
}

function buildReason(
  t: ScoredTeam & { games: TeamGame[]; h2hOver: string | null },
  ctx: ReasonCtx,
): string {
  const parts: string[] = [];

  // --- preseason ----------------------------------------------------------
  // Week 0 has no résumé, and pretending otherwise is the fastest way to lose
  // a reader's trust. Say plainly that this is a projection off ratings.
  if (ctx.weeksPlayed === 0 || !t.games.length) {
    const bits: string[] = [];
    if (ctx.preseasonRank) bits.push(`preseason #${ctx.preseasonRank} in the Coaches Poll`);
    else bits.push("unranked in the preseason Coaches Poll");
    if (ctx.spRank) bits.push(`SP+ ${ordinal(ctx.spRank)}`);
    const head = ctx.weeksPlayed === 0
      ? `No games played: ${bits.join(", ")}`
      : `Has not played: ${bits.join(", ")}`;
    parts.push(head);
    parts.push("ranking is a ratings projection, not a résumé");
    return finishReason(parts, t, ctx, /*includeMovement=*/false);
  }

  // --- what happened this week -------------------------------------------
  const thisWeek = ctx.lastPlayedWeek === null
    ? []
    : t.games.filter(g => g.week === ctx.lastPlayedWeek);

  if (!thisWeek.length) {
    // Idle. The interesting thing is what happened AROUND them.
    if (t.delta !== null && t.delta < 0) parts.push(`Idle; passed by ${Math.abs(t.delta)} ${Math.abs(t.delta) === 1 ? "team" : "teams"} that played`);
    else if (t.delta !== null && t.delta > 0) parts.push(`Idle; moved up as teams above them lost`);
    else parts.push("Idle this week");
  } else {
    for (const g of thisWeek) {
      const label = opponentLabel(g.opponent, ctx);
      const score = `${g.pointsFor}-${g.pointsAgainst}`;
      if (g.won) {
        const verb = g.site === "away" ? `Won at ${label}` : g.site === "neutral" ? `Beat ${label} on a neutral field` : `Beat ${label}`;
        let clause = `${verb} ${score}`;
        // The quality-win BONUS keys on the opponent's rating rank; the label
        // shows their published rank. Those can differ by a place or two, and
        // printing "beat #31 — a top-25 win" would read as a bug. Say which
        // top 25 it was.
        const oppPublished = ctx.rankBySchool.get(g.opponent) ?? null;
        if (g.oppRank !== null && g.oppRank <= W.QUALITY_WIN_RANK) {
          clause += (oppPublished !== null && oppPublished <= W.QUALITY_WIN_RANK)
            ? " — a top-25 win"
            : " — a quality win on the ratings";
        } else if (g.margin > ctx.cfg.marginCap) clause += " — margin credited to the cap";
        parts.push(clause);
      } else {
        const verb = g.site === "away" ? `Lost at ${label}` : g.site === "neutral" ? `Lost to ${label} on a neutral field` : `Lost at home to ${label}`;
        let clause = `${verb} ${score}`;
        if (g.oppRank === null) clause += " — a loss outside the FBS, the worst kind there is";
        else if (g.oppRank > W.BAD_LOSS_RANK) clause += " — the kind of loss the committee does not forgive";
        else if (g.oppRank <= 10) clause += " — barely a blemish at that address";
        parts.push(clause);
      }
    }
  }

  // --- the loss that is still holding them down ---------------------------
  // A bad loss in September is why a team is 14th in November, and a reason
  // that only describes last Saturday never says so. One clause, worst loss
  // only, and only when it did not already appear above.
  const carried = t.games
    .filter(g => !g.won && !thisWeek.includes(g))
    .filter(g => g.oppRank === null || g.oppRank > W.BAD_LOSS_RANK)
    .sort((a, b) => (b.oppRank ?? Number.MAX_SAFE_INTEGER) - (a.oppRank ?? Number.MAX_SAFE_INTEGER))[0];
  if (carried) {
    parts.push(`still carrying the week ${carried.week} loss to ${opponentLabel(carried.opponent, ctx)}`);
  }

  // --- the championship, if it is the reason ------------------------------
  if (ctx.champion && ctx.weeksPlayed >= W.CHAMP_BONUS_FROM_WEEK) {
    parts.push(ctx.champion.projected
      ? `projected ${ctx.champion.conference} champion`
      : `${ctx.champion.conference} champion`);
  }

  return finishReason(parts, t, ctx, /*includeMovement=*/true);
}

function finishReason(
  parts: string[],
  t: ScoredTeam & { h2hOver: string | null },
  ctx: ReasonCtx,
  includeMovement: boolean,
): string {
  if (t.sosRank) parts.push(`SoS ${ordinal(t.sosRank)}`);

  if (t.h2hOver) parts.push(`held above ${t.h2hOver} on the head-to-head`);

  if (includeMovement && t.delta !== null && t.delta !== 0) {
    parts.push(t.delta > 0 ? `up ${t.delta} to #${t.rank}` : `down ${Math.abs(t.delta)} to #${t.rank}`);
  } else if (includeMovement && t.delta === 0) {
    parts.push(`held at #${t.rank}`);
  }

  let line = parts.filter(Boolean).join("; ");
  line = line.charAt(0).toUpperCase() + line.slice(1);
  if (line.length > REASON_MAX) line = line.slice(0, REASON_MAX - 1).replace(/[;,\s]+$/, "") + "…";
  return line;
}

// ===========================================================================
// PURE CORE — 5. Champions
// ===========================================================================

/** The minimum week a conference championship game can plausibly appear in. */
const CHAMPIONSHIP_WEEK_MIN = 13;

/**
 * Project each Power Four champion as that conference's highest-ranked team.
 *
 * This is what the model has to do for most of the season: on the second
 * Tuesday in October nobody has won anything, but the bracket still has to be
 * drawn, and drawing it without the four automatic bids would produce a
 * completely different — and wrong — twelve.
 *
 * `projected: true` on every pick, and that flag is carried all the way to the
 * bracket output so the page can say "projected ACC champion" rather than
 * asserting something that has not happened.
 */
export function projectChampions(
  rankings: Array<{ school: string; conference: string | null; rank: number }>,
  conferences: readonly string[] = P4_CONFERENCES,
): ChampionPick[] {
  const best = new Map<string, { school: string; rank: number }>();
  for (const r of rankings || []) {
    const conf = r?.conference;
    if (!conf || !conferences.includes(conf)) continue;
    const cur = best.get(conf);
    if (!cur || num(r.rank) < cur.rank) best.set(conf, { school: String(r.school), rank: num(r.rank) });
  }
  return conferences
    .filter(c => best.has(c))
    .map(c => ({ conference: c, school: best.get(c)!.school, projected: true }));
}

/**
 * Actual champions, where a conference championship game can be identified.
 *
 * There is no "this was the title game" flag in `games`, so this uses the
 * three properties every Power Four championship game has had and no regular
 * conference game has: it is in week >= 13, both teams are in the same
 * conference, and it is at a NEUTRAL SITE (Charlotte, Indianapolis, Arlington,
 * Atlanta). Two conference rivals meeting on neutral ground in December is a
 * title game.
 *
 * ASSUMPTION FLAGGED IN CFP-MODEL-NOTES.md: this has never been run against a
 * completed season. If a conference ever plays its title game on a campus, or
 * CFBD marks one non-neutral, that conference falls back to a projection —
 * which is wrong but not broken, and visibly labelled "projected".
 */
export function detectChampions(
  games: GameInput[],
  conferenceOf: Map<string, string | null>,
  conferences: readonly string[] = P4_CONFERENCES,
): ChampionPick[] {
  const out: ChampionPick[] = [];
  const seen = new Set<string>();

  // Latest first: if a conference somehow matches twice, the December game wins.
  const candidates = (games || [])
    .filter(g => isScored(g) && num(g.week) >= CHAMPIONSHIP_WEEK_MIN && !!g.neutralSite)
    .sort((a, b) => num(b.week) - num(a.week));

  for (const g of candidates) {
    const home = String(g.homeTeam || "").trim();
    const away = String(g.awayTeam || "").trim();
    const ch = conferenceOf.get(home) ?? null;
    const ca = conferenceOf.get(away) ?? null;
    if (!ch || ch !== ca) continue;
    if (!conferences.includes(ch)) continue;
    if (seen.has(ch)) continue;
    seen.add(ch);
    const winner = num(g.homePoints) > num(g.awayPoints) ? home : away;
    out.push({ conference: ch, school: winner, projected: false });
  }
  return out;
}

/**
 * Real champions where they are known, projections everywhere else. This is
 * what the model hands the bracket every week of the season.
 */
export function resolveChampions(
  rankings: Array<{ school: string; conference: string | null; rank: number }>,
  games: GameInput[],
  conferenceOf: Map<string, string | null>,
): ChampionPick[] {
  const decided = detectChampions(games, conferenceOf);
  const have = new Set(decided.map(c => c.conference));
  const projected = projectChampions(rankings).filter(c => !have.has(c.conference));
  // Stable conference order so the bracket's notes read the same way each week.
  const all = [...decided, ...projected];
  return P4_CONFERENCES.map(c => all.find(x => x.conference === c)).filter(Boolean) as ChampionPick[];
}

// ===========================================================================
// PURE CORE — 6. buildBracket()
// ===========================================================================

export interface BracketRankInput {
  rank: number;
  school: string;
  conference: string | null;
}

export type BidType = "champ" | "g6" | "atlarge";

export interface BracketSeed {
  seed: number;
  school: string;
  conference: string | null;
  bid: BidType;
  /** Where the ranking had them. This — not the bid — decides the seed. */
  modelRank: number;
  bye: boolean;
  opponent: string | null;
  host: boolean;
  /** true when this team's automatic bid rests on a projected championship. */
  projected: boolean;
}

export interface BracketBubbleEntry {
  rank: number;
  school: string;
  conference: string | null;
  note: string;
}

export interface BracketResult {
  seeds: BracketSeed[];
  firstRound: Array<{ home: BracketSeed; away: BracketSeed }>;
  bubble: BracketBubbleEntry[];
  champions: ChampionPick[];
  /** Anything unusual about this field, in plain English. */
  notes: string[];
}

/** Either shape is accepted, because both are natural to write in a test. */
export type ChampionsByConf =
  | ChampionPick[]
  | Record<string, string | { school: string; projected?: boolean }>;

function normalizeChampions(input: ChampionsByConf | undefined | null): ChampionPick[] {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input
      .filter(c => c && c.school && c.conference)
      .map(c => ({ conference: String(c.conference), school: String(c.school).trim(), projected: !!c.projected }));
  }
  const out: ChampionPick[] = [];
  for (const [conference, v] of Object.entries(input)) {
    if (!v) continue;
    if (typeof v === "string") out.push({ conference, school: v.trim(), projected: false });
    else if (v.school) out.push({ conference, school: String(v.school).trim(), projected: !!v.projected });
  }
  return out;
}

/**
 * The 2026 twelve-team field. PURE — no env, no D1, no clock.
 *
 * THE 2026 CHANGE, and the thing most likely to be implemented wrong:
 * **straight seeding**. The four highest-ranked teams OVERALL get the byes,
 * whether or not they won a conference. The old format reserved the top four
 * seeds for the top four conference champions, which could drop the #1 team in
 * the country to the 5 seed. That rule is gone. Nothing below reserves a seed
 * for a champion; a champion's bid guarantees them a PLACE in the field, never
 * a POSITION in it.
 *
 * Selection order:
 *   1. Four Power Four champions (from `championsByConf`; any conference not
 *      supplied is projected as its own highest-ranked team, flagged).
 *   2. One Group of Six bid: the highest-ranked team from the six G6
 *      conferences, champion or not.
 *   3. Seven at-large, highest-ranked remaining. Notre Dame is eligible here.
 *   4. Sort all twelve by model rank -> seeds 1..12.
 *   5. Seeds 1-4 get byes. 5v12, 6v11, 7v10, 8v9 at the better seed's home.
 */
export function buildBracket(
  rankings: BracketRankInput[],
  championsByConf?: ChampionsByConf,
  opts?: { fieldSize?: number; byes?: number; bubbleSize?: number },
): BracketResult {
  const fieldSize = opts?.fieldSize ?? 12;
  const byeCount = opts?.byes ?? 4;
  const bubbleSize = opts?.bubbleSize ?? BUBBLE_SIZE;
  const notes: string[] = [];

  // Rank order, de-duplicated. A school appearing twice would be seeded twice.
  const seenSchool = new Set<string>();
  const ranked: BracketRankInput[] = [];
  for (const r of (rankings || []).slice().sort((a, b) => num(a.rank) - num(b.rank))) {
    const school = String(r?.school || "").trim();
    if (!school || seenSchool.has(school)) continue;
    seenSchool.add(school);
    ranked.push({ rank: num(r.rank), school, conference: r.conference ?? null });
  }
  const rankOf = new Map<string, number>();
  const confOf = new Map<string, string | null>();
  for (const r of ranked) { rankOf.set(r.school, r.rank); confOf.set(r.school, r.conference); }

  // --- champions: supplied, else projected --------------------------------
  const supplied = normalizeChampions(championsByConf);
  const bySuppliedConf = new Map(supplied.map(c => [c.conference, c]));
  const champions: ChampionPick[] = [];
  for (const conf of P4_CONFERENCES) {
    const given = bySuppliedConf.get(conf);
    if (given) { champions.push(given); continue; }
    const best = ranked.find(r => r.conference === conf);
    if (best) {
      champions.push({ conference: conf, school: best.school, projected: true });
    } else {
      notes.push(`No ranked ${conf} team — that automatic bid could not be assigned and became an at-large.`);
    }
  }
  // Champions supplied for conferences outside the Power Four (a G6 title, say)
  // are kept for the record but earn no automatic bid: the G6 has ONE spot and
  // it goes to the highest-ranked G6 team, champion or not.
  for (const c of supplied) if (!P4_SET.has(c.conference)) champions.push(c);

  const selected: Array<{ school: string; bid: BidType; projected: boolean }> = [];
  const inField = new Set<string>();
  const take = (school: string, bid: BidType, projected: boolean) => {
    if (!school || inField.has(school) || selected.length >= fieldSize) return;
    inField.add(school);
    selected.push({ school, bid, projected });
  };

  // 1. Power Four champions.
  for (const conf of P4_CONFERENCES) {
    const c = champions.find(x => x.conference === conf);
    if (!c) continue;
    if (!rankOf.has(c.school)) {
      // A champion who is not in the ranking still has to be in the field —
      // that is what "automatic" means. They seed last, behind everyone ranked.
      const bottom = (ranked.length ? ranked[ranked.length - 1].rank : 0) + 1 + champions.indexOf(c);
      rankOf.set(c.school, bottom);
      confOf.set(c.school, conf);
      notes.push(`${c.school} is the ${conf} champion but is outside the ranking; seeded last, as the automatic bid requires.`);
    }
    take(c.school, "champ", c.projected);
  }

  // 2. The single Group of Six bid — highest-ranked G6 team, champion or not.
  const g6 = ranked.find(r => isGroupOfSix(r.conference) && !inField.has(r.school));
  if (g6) take(g6.school, "g6", false);
  else notes.push("No Group of Six team appears in the ranking; that automatic bid could not be assigned.");

  // 3. At-large, highest-ranked remaining. Independents are eligible here.
  for (const r of ranked) {
    if (selected.length >= fieldSize) break;
    take(r.school, "atlarge", false);
  }
  if (selected.length < fieldSize) {
    notes.push(`Only ${selected.length} teams available; the field is short of ${fieldSize}.`);
  }

  // 4. STRAIGHT SEEDING. Model rank alone. No reordering for champions.
  const ordered = selected
    .map(s => ({ ...s, modelRank: rankOf.get(s.school) ?? Number.MAX_SAFE_INTEGER, conference: confOf.get(s.school) ?? null }))
    .sort((a, b) => a.modelRank - b.modelRank || a.school.localeCompare(b.school));

  const seeds: BracketSeed[] = ordered.map((s, i) => ({
    seed: i + 1,
    school: s.school,
    conference: s.conference,
    bid: s.bid,
    modelRank: s.modelRank,
    bye: i < byeCount,
    opponent: null,
    host: false,
    projected: s.projected,
  }));

  // 5. First round: 5v12, 6v11, 7v10, 8v9, at the better seed's home stadium.
  const firstRound: Array<{ home: BracketSeed; away: BracketSeed }> = [];
  const bySeed = new Map(seeds.map(s => [s.seed, s]));
  const lowest = byeCount + 1;                    // 5
  const highest = fieldSize;                      // 12
  for (let hi = lowest; hi < lowest + Math.floor((highest - byeCount) / 2); hi++) {
    const lo = highest - (hi - lowest);            // 12, 11, 10, 9
    const home = bySeed.get(hi), away = bySeed.get(lo);
    if (!home || !away) continue;
    home.opponent = away.school;
    home.host = true;
    away.opponent = home.school;
    away.host = false;
    firstRound.push({ home, away });
  }

  // --- bubble -------------------------------------------------------------
  const outs = ranked.filter(r => !inField.has(r.school)).slice(0, bubbleSize);
  const bubble: BracketBubbleEntry[] = outs.map((r, i) => ({
    rank: r.rank,
    school: r.school,
    conference: r.conference,
    note: bubbleNote(i, r, champions),
  }));

  if (seeds.some(s => s.projected)) {
    const which = seeds.filter(s => s.projected).map(s => `${s.school} (${s.conference})`).join(", ");
    notes.push(`Automatic bids resting on a PROJECTED conference championship: ${which}.`);
  }

  return { seeds, firstRound, bubble, champions, notes };
}

function bubbleNote(index: number, r: BracketRankInput, champions: ChampionPick[]): string {
  const isProjectedChamp = champions.some(c => c.school === r.school && c.projected);
  if (isProjectedChamp) return "in with a conference title, out without one";
  if (isGroupOfSix(r.conference)) return index === 0
    ? "first team out; would need the Group of Six bid to get in"
    : "Group of Six, behind the automatic bid";
  switch (index) {
    case 0: return "first team out";
    case 1: return "second team out";
    case 2: return "third team out";
    default: return "still in the conversation";
  }
}

// ===========================================================================
// I/O — loaders. Everything below this line talks to D1; nothing above it does.
// ===========================================================================

/**
 * Tunables from `cfp_config`, with the schema's own defaults as the fallback.
 *
 * A missing row, a missing TABLE, or a value somebody typed as "twenty-one"
 * all land in the same place: the defaults. The ranking must not be blocked by
 * a config table, because the config table exists to avoid deploys, not to
 * become a new way for the feature to fail.
 */
export async function loadCfpConfig(db: D1Database): Promise<CfpConfig> {
  const cfg: CfpConfig = { ...DEFAULT_CFP_CONFIG };
  try {
    const { results } = await db.prepare(`SELECT key, value FROM cfp_config`).all<{ key: string; value: string }>();
    const map = new Map((results || []).map(r => [String(r.key), String(r.value ?? "")]));
    const n = (k: string, d: number) => {
      const v = nullableNum(map.get(k));
      return v === null ? d : v;
    };
    cfg.preseasonDecay = n("preseason_decay", DEFAULT_CFP_CONFIG.preseasonDecay);
    cfg.marginCap = n("margin_cap", DEFAULT_CFP_CONFIG.marginCap);
    cfg.roadBonus = n("road_bonus", DEFAULT_CFP_CONFIG.roadBonus);
    cfg.qualityWin = n("quality_win", DEFAULT_CFP_CONFIG.qualityWin);
    cfg.badLoss = n("bad_loss", DEFAULT_CFP_CONFIG.badLoss);
    const model = map.get("ai_model");
    if (model) cfg.aiModel = model;
    const enabled = map.get("ai_enabled");
    if (enabled !== undefined) cfg.aiEnabled = enabled === "1" || enabled.toLowerCase() === "true";
  } catch (e) {
    console.warn(`[cfp] cfp_config unreadable, using defaults (has cfp-schema.sql been applied?):`, e);
  }
  return mergeConfig(cfg);
}

/** Everything the pure core needs, pulled out of local D1 in nine queries. */
export interface SeasonData {
  teams: TeamInput[];
  games: GameInput[];
  conferenceOf: Map<string, string | null>;
  /** Distinct weeks with a completed game at or before the requested week. */
  weeksPlayed: number;
  lastPlayedWeek: number | null;
  /**
   * Everything below is FOR THE AI DIGEST ONLY. scoreTeams() never sees any of
   * it, and adding it here changed no ranking. Each map is keyed by school and
   * simply has no entry for a team whose row is missing, which is how the
   * digest ends up printing nothing rather than printing a zero.
   */
  context: Map<string, TeamContext>;
  /** Recruiting class rank for this season, by school. */
  recruiting: Map<string, number>;
  /** The betting market's view of each team's remaining games. */
  market: Map<string, MarketOutlook>;
}

/**
 * A read whose failure must not cost us the ranking.
 *
 * The three context tables are not all in this repo's schema files:
 * `ff_team_context` is created by the fantasy feature and a database built
 * only from `schema.sql` + `cfp-schema.sql` does not have it. A missing table
 * makes D1 reject, and a rejection inside Promise.all takes down the whole
 * loader — which would mean the AI digest getting richer had broken the model
 * ranking. So these three degrade to empty, loudly, and the digest simply says
 * less that week.
 */
function softRows<T>(p: Promise<D1Result<T>>, label: string): Promise<T[]> {
  return p.then(r => (r?.results || []) as T[]).catch(e => {
    console.warn(`[cfp] ${label} unreadable; the AI digest will omit it:`, e);
    return [] as T[];
  });
}

/**
 * Nine queries in one Promise.all, no CFBD, no fan-out. ~138 teams and a few
 * hundred games is a small enough working set to hold in memory and score in
 * one pass — the resumability machinery scout.ts needs is not needed here, and
 * adding it would be complexity with nothing to buy.
 *
 * The three digest-only reads ride in the SAME round trip as the six the model
 * needs. They are extra rows over a connection already open, not extra
 * latency: a sequential read per table would have made the AI path three trips
 * slower for data it uses to write one line per team.
 */
export async function loadSeasonData(env: Env, season: number, week: number): Promise<SeasonData> {
  const db = env.DB;

  const [
    teamRows, pollRows, spRows, fpiRows, recordRows, gameRows,
    contextRows, recruitRows, marketRows, advRows,
  ] = await Promise.all([
    db.prepare(`SELECT school, conference FROM teams WHERE classification = 'fbs' ORDER BY school`)
      .all<{ school: string; conference: string | null }>(),

    // Week 1 is the preseason anchor. MIN(week) rather than a hard-coded 1 so
    // a season whose first poll landed in week 0 or 2 still anchors correctly.
    db.prepare(
      `SELECT school, rank FROM poll_ranks
        WHERE season = ? AND poll = 'Coaches Poll'
          AND week = (SELECT MIN(week) FROM poll_ranks WHERE season = ? AND poll = 'Coaches Poll')
        ORDER BY rank`
    ).bind(season, season).all<{ school: string; rank: number }>(),

    // SP+ overall lives in rating/ranking; the offence/defence splits are
    // inside detail_json. LOWER defensive SP+ is a BETTER defence — carried
    // through to the AI digest with that spelled out, so the model does not
    // read a -14 defence as bad.
    db.prepare(
      `SELECT team, rating, ranking,
              json_extract(detail_json, '$.offense.rating') AS off_rating,
              json_extract(detail_json, '$.defense.rating') AS def_rating
         FROM team_ratings WHERE season = ? AND system = ?`
    ).bind(season, SP_SYSTEM).all<any>(),

    db.prepare(`SELECT team, rating, ranking FROM team_ratings WHERE season = ? AND system = ?`)
      .bind(season, FPI_SYSTEM).all<any>(),

    db.prepare(
      `SELECT team, total_wins, total_losses, conf_wins, conf_losses
         FROM team_records WHERE season = ?`
    ).bind(season).all<any>(),

    db.prepare(
      `SELECT week, home_team, home_points, away_team, away_points,
              neutral_site, conference_game
         FROM games
        WHERE season = ? AND season_type = ? AND completed = 1 AND week <= ?
        ORDER BY week`
    ).bind(season, SEASON_TYPE, week).all<any>(),

    // --- digest only, from here down ------------------------------------
    // Returning production and talent. `sp_off_rating`, `sp_off_rank`, `pace`
    // and `run_rate` are deliberately NOT read: refreshTeamContext() fills the
    // sp_off_* columns from the PRIOR season's SP+, and printing a stale
    // offensive rating beside this season's overall SP+ would read as a
    // contradiction in our own data. Pace and run rate describe how a team
    // plays, not how good it is, and a committee does not rank on tempo.
    softRows<any>(
      db.prepare(`SELECT team, talent, returning_ppa, returning_usage FROM ff_team_context WHERE season = ?`)
        .bind(season).all<any>(),
      "ff_team_context",
    ),

    // Recruiting class rank. `points` is not read: the rank is the whole
    // signal, and the raw point total means nothing without the field beside it.
    // "rank" is quoted and aliased because RANK is also a window function, and
    // a bare one in a SELECT list is an ambiguity not worth leaving lying around.
    softRows<any>(
      db.prepare(`SELECT team, "rank" AS class_rank FROM recruiting_teams WHERE year = ?`)
        .bind(season).all<any>(),
      "recruiting_teams",
    ),

    // The market on every REMAINING game. `betting_lines.game_id` references
    // betting_games(id), and betting_games mirrors games(id) — so the join to
    // `games` is what gives us the schedule context (which week, who is home,
    // and whether it has been played yet) that betting_games alone does not.
    //
    // AVG over providers is the consensus line: the books disagree by a
    // half-point and picking one arbitrarily would make the number depend on
    // which book happened to be ingested first.
    softRows<any>(
      db.prepare(
        `SELECT g.home_team AS home_team, g.away_team AS away_team, AVG(b.spread) AS spread
           FROM games g
           JOIN betting_lines b ON b.game_id = g.id
          WHERE g.season = ? AND g.season_type = ? AND g.completed = 0
            AND g.week >= ? AND b.spread IS NOT NULL
          GROUP BY g.id`
      ).bind(season, SEASON_TYPE, week).all<any>(),
      "betting_lines",
    ),

    // Opponent-adjusted efficiency. softRows() because this table is created
    // by adv-schema.sql, which may not have been applied yet — and one
    // rejected promise in this Promise.all would take the entire model run
    // down with it, not just the adjusted term.
    softRows<any>(
      db.prepare(`SELECT team, off_ppa, def_ppa FROM team_adv_season WHERE season = ?`)
        .bind(season).all<any>(),
      "team_adv_season",
    ),
  ]);

  const poll = new Map<string, number>();
  for (const r of pollRows.results || []) poll.set(String(r.school).trim(), num(r.rank));

  const sp = new Map<string, { rating: number | null; rank: number | null; off: number | null; def: number | null }>();
  for (const r of spRows.results || []) {
    if (!r?.team) continue;
    sp.set(String(r.team).trim(), {
      rating: nullableNum(r.rating), rank: nullableNum(r.ranking),
      off: nullableNum(r.off_rating), def: nullableNum(r.def_rating),
    });
  }

  const fpi = new Map<string, { rating: number | null; rank: number | null }>();
  for (const r of fpiRows.results || []) {
    if (!r?.team) continue;
    fpi.set(String(r.team).trim(), { rating: nullableNum(r.rating), rank: nullableNum(r.ranking) });
  }

  const rec = new Map<string, any>();
  for (const r of recordRows.results || []) if (r?.team) rec.set(String(r.team).trim(), r);

  // Net adjusted efficiency. def_ppa is points ALLOWED per play, so the two
  // are subtracted, not added — a team with a good offence and a good defence
  // has a high off_ppa and a LOW def_ppa. Requires both halves: a team with
  // only one of them would score as though the missing side were league
  // average, which is a guess dressed up as a measurement.
  const advNet = new Map<string, number>();
  for (const r of advRows || []) {
    if (!r?.team) continue;
    const off = nullableNum(r.off_ppa);
    const def = nullableNum(r.def_ppa);
    if (off === null || def === null) continue;
    advNet.set(String(r.team).trim(), off - def);
  }

  const conferenceOf = new Map<string, string | null>();
  const seen = new Set<string>();
  const teams: TeamInput[] = [];
  for (const r of teamRows.results || []) {
    const school = String(r?.school || "").trim();
    if (!school || seen.has(school)) continue;   // `teams` has no UNIQUE on school
    seen.add(school);
    conferenceOf.set(school, r.conference ?? null);
    const s = sp.get(school), f = fpi.get(school), rr = rec.get(school);
    teams.push({
      school,
      conference: r.conference ?? null,
      preseasonRank: poll.get(school) ?? null,
      sp: s?.rating ?? null,
      spRank: s?.rank ?? null,
      spOffense: s?.off ?? null,
      spDefense: s?.def ?? null,
      fpi: f?.rating ?? null,
      fpiRank: f?.rank ?? null,
      advNet: advNet.get(school) ?? null,
      wins: num(rr?.total_wins),
      losses: num(rr?.total_losses),
      confWins: num(rr?.conf_wins),
      confLosses: num(rr?.conf_losses),
    });
  }

  const games: GameInput[] = (gameRows.results || []).map((g: any) => ({
    week: num(g.week),
    homeTeam: String(g.home_team || "").trim(),
    homePoints: nullableNum(g.home_points),
    awayTeam: String(g.away_team || "").trim(),
    awayPoints: nullableNum(g.away_points),
    neutralSite: num(g.neutral_site) === 1,
    conferenceGame: num(g.conference_game) === 1,
    completed: true,
  })).filter(g => g.homeTeam && g.awayTeam);

  const weeks = new Set<number>();
  let last: number | null = null;
  for (const g of games) {
    if (!isScored(g)) continue;
    weeks.add(g.week);
    if (last === null || g.week > last) last = g.week;
  }

  if (!teams.length) {
    console.warn(`[cfp] no FBS teams in the local database — has the teams cron run?`);
  }
  if (!poll.size) {
    console.warn(`[cfp] no preseason Coaches Poll for ${season}; the preseason anchor is zero for every team`);
  }
  if (!sp.size && !fpi.size) {
    console.warn(`[cfp] no SP+ or FPI rows for ${season}; opponent quality falls back to the preseason poll`);
  }

  const context = buildTeamContextIndex(contextRows);

  // A recruiting rank of 0 is not a #0 class, it is a bad row. Drop it rather
  // than let it print as the best class in the country.
  const recruiting = new Map<string, number>();
  for (const r of recruitRows) {
    const school = String(r?.team || "").trim();
    const rank = nullableNum(r?.class_rank);
    if (school && rank !== null && rank > 0) recruiting.set(school, Math.round(rank));
  }

  const market = summariseMarket(marketRows.map((r: any) => ({
    homeTeam: String(r?.home_team || "").trim(),
    awayTeam: String(r?.away_team || "").trim(),
    spread: nullableNum(r?.spread),
  })));

  return {
    teams, games, conferenceOf, weeksPlayed: weeks.size, lastPlayedWeek: last,
    context, recruiting, market,
  };
}

/** The same source's most recent EARLIER week, for prev_rank / delta. */
async function loadPreviousRanks(
  db: D1Database, season: number, week: number, source: string,
): Promise<PrevRank[]> {
  try {
    const { results } = await db.prepare(
      `SELECT school, rank FROM cfp_rankings
        WHERE season = ? AND source = ?
          AND week = (SELECT MAX(week) FROM cfp_rankings
                       WHERE season = ? AND source = ? AND week < ?)`
    ).bind(season, source, season, source, week).all<{ school: string; rank: number }>();
    return (results || []).map(r => ({ school: String(r.school), rank: num(r.rank) }));
  } catch (e) {
    // A first-ever run has no cfp_rankings rows and that is not an error, but a
    // genuinely broken table should not take the whole ranking down either.
    console.warn(`[cfp] previous ${source} ranking unreadable; deltas will be null:`, e);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Writers
// ---------------------------------------------------------------------------

/** Chunked D1 writes, 50 at a time, matching fantasy.ts and scout.ts. */
async function writeChunked(db: D1Database, stmts: D1PreparedStatement[], tag: string): Promise<number> {
  let written = 0;
  for (let i = 0; i < stmts.length; i += D1_CHUNK) {
    const slice = stmts.slice(i, i + D1_CHUNK);
    await db.batch(slice);
    written += slice.length;
  }
  if (written) console.log(`[cfp] ${tag}: ${written} rows`);
  return written;
}

async function logRun(
  db: D1Database, season: number, week: number, source: string,
  status: "ok" | "error" | "skipped", model: string | null, ms: number, detail: string | null,
): Promise<void> {
  try {
    await db.prepare(
      `INSERT INTO cfp_runs (season, week, source, status, model, ms, detail, done_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(season, week, source) DO UPDATE SET
         status = excluded.status, model = excluded.model, ms = excluded.ms,
         detail = excluded.detail, done_at = excluded.done_at`
    ).bind(season, week, source, status, model, Math.round(ms), detail ? detail.slice(0, 1000) : null, nowSec()).run();
  } catch (e) {
    // Losing the log entry must never lose the ranking that was already written.
    console.error(`[cfp] could not write cfp_runs for ${source} week ${week}:`, e);
  }
}

/**
 * Does cfp_bracket carry the `projected` column?
 *
 * The schema in cfp-schema.sql has it, but a database created from an earlier
 * copy will not, and an INSERT naming a column that does not exist fails the
 * whole batch. One PRAGMA per run is cheaper than losing a bracket.
 */
async function bracketHasProjected(db: D1Database): Promise<boolean> {
  try {
    const { results } = await db.prepare(`PRAGMA table_info(cfp_bracket)`).all<{ name: string }>();
    return (results || []).some(r => String(r?.name) === "projected");
  } catch {
    return false;
  }
}

// ===========================================================================
// I/O — the model ranking
// ===========================================================================

export interface CfpRunResult {
  /** "explain" is the third pass — it ranks nothing, it argues about the gaps. */
  source: "model" | "ai" | "explain";
  season: number;
  week: number;
  status: "ok" | "error" | "skipped";
  ranked: number;
  ms: number;
  detail: string;
  /** Present on a successful model run. */
  bracket?: BracketResult;
  top25?: Array<{ rank: number; school: string; reason: string }>;
}

/**
 * The committee-mimicking ranking, the 2026 bracket, and the bubble.
 *
 * Loads local D1, hands it all to scoreTeams() and buildBracket(), writes the
 * three tables. Deliberately not resumable: it is one pass over ~138 teams and
 * a few hundred games, it either finishes inside the invocation or something
 * is wrong that a retry cursor would not fix.
 *
 * Writes are DELETE-then-INSERT per (season, week, source) rather than upsert,
 * because the membership of a top 25 changes: a team that dropped out last
 * week would otherwise linger forever at its old rank.
 */
export async function computeModelRanking(env: Env, season: number, week: number): Promise<CfpRunResult> {
  const started = Date.now();
  const db = env.DB;
  const src = "model" as const;

  const cfg = await loadCfpConfig(db);
  const data = await loadSeasonData(env, season, week);

  if (!data.teams.length) {
    const detail = "no FBS teams in the local database";
    console.error(`[cfp] model week ${week}: ${detail}`);
    await logRun(db, season, week, src, "error", null, Date.now() - started, detail);
    return { source: src, season, week, status: "error", ranked: 0, ms: Date.now() - started, detail };
  }

  const previous = await loadPreviousRanks(db, season, week, src);

  // Champions have to be known before the composite, because the championship
  // bonus is part of it — but projecting them needs a ranking. So: score once
  // without the bonus, resolve champions off that order, then score again with
  // it. Two passes over 138 teams, and only in the final weeks does the second
  // pass differ from the first at all.
  const firstPass = scoreTeams({ season, week, teams: data.teams, games: data.games, config: cfg, previous });
  const champions = resolveChampions(
    firstPass.teams.map(t => ({ school: t.school, conference: t.conference, rank: t.rank })),
    data.games,
    data.conferenceOf,
  );

  const scored = data.weeksPlayed >= W.CHAMP_BONUS_FROM_WEEK
    ? scoreTeams({ season, week, teams: data.teams, games: data.games, config: cfg, previous, champions })
    : firstPass;

  const bracket = buildBracket(
    scored.teams.map(t => ({ rank: t.rank, school: t.school, conference: t.conference })),
    champions,
  );

  const ts = nowSec();
  const top = scored.top25;

  // --- cfp_rankings -------------------------------------------------------
  await db.prepare(`DELETE FROM cfp_rankings WHERE season = ? AND week = ? AND source = ?`)
    .bind(season, week, src).run();
  await writeChunked(db, top.map(t => db.prepare(
    `INSERT INTO cfp_rankings
       (season, week, source, rank, school, conference, score, prev_rank, delta,
        wins, losses, sos_rank, reason, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    season, week, src, t.rank, t.school, t.conference, t.score,
    t.prevRank, t.delta, t.wins, t.losses, t.sosRank, t.reason, ts,
  )), "model rankings");

  // --- cfp_bracket --------------------------------------------------------
  const hasProjected = await bracketHasProjected(db);
  await db.prepare(`DELETE FROM cfp_bracket WHERE season = ? AND week = ?`).bind(season, week).run();
  await writeChunked(db, bracket.seeds.map(s => hasProjected
    ? db.prepare(
        `INSERT INTO cfp_bracket
           (season, week, seed, school, conference, bid, model_rank, bye, opponent, host, projected, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(season, week, s.seed, s.school, s.conference, s.bid, s.modelRank,
             s.bye ? 1 : 0, s.opponent, s.host ? 1 : 0, s.projected ? 1 : 0, ts)
    : db.prepare(
        `INSERT INTO cfp_bracket
           (season, week, seed, school, conference, bid, model_rank, bye, opponent, host, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(season, week, s.seed, s.school, s.conference, s.bid, s.modelRank,
             s.bye ? 1 : 0, s.opponent, s.host ? 1 : 0, ts)
  ), "bracket seeds");

  // --- cfp_bubble ---------------------------------------------------------
  await db.prepare(`DELETE FROM cfp_bubble WHERE season = ? AND week = ?`).bind(season, week).run();
  await writeChunked(db, bracket.bubble.map(b => db.prepare(
    `INSERT INTO cfp_bubble (season, week, rank, school, conference, note, updated_at)
     VALUES (?,?,?,?,?,?,?)`
  ).bind(season, week, b.rank, b.school, b.conference, b.note, ts)), "bubble");

  const ms = Date.now() - started;
  const detail = JSON.stringify({
    weeksPlayed: data.weeksPlayed,
    lastPlayedWeek: data.lastPlayedWeek,
    teamsScored: scored.teams.length,
    gamesScored: data.games.length,
    preseasonWeight: round2(Math.max(0, 1 - data.weeksPlayed / cfg.preseasonDecay)),
    champions: champions.map(c => `${c.conference}: ${c.school}${c.projected ? " (projected)" : ""}`),
    notes: bracket.notes,
  });
  await logRun(db, season, week, src, "ok", null, ms, detail);
  console.log(`[cfp] model week ${week}: ${top.length} ranked, ${bracket.seeds.length} seeded, ${ms}ms`);

  return {
    source: src, season, week, status: "ok",
    ranked: top.length, ms, detail,
    bracket,
    top25: top.map(t => ({ rank: t.rank, school: t.school, reason: t.reason })),
  };
}

// ===========================================================================
// I/O — the AI ranking
//
// The rule this whole section is built around: the AI is a SECOND OPINION and
// nothing more. It cannot write a school that does not exist, it cannot write
// more than 25 rows, it cannot throw, and it cannot run before the model
// ranking — which is already in the database by the time anything here runs.
// ===========================================================================

/**
 * Normalised form of a school name, for matching what the AI said against what
 * the `teams` table actually contains. Strips case, accents, punctuation and
 * spacing: "Texas A&M" -> "texasam", "San José State" -> "sanjosestate",
 * "Hawai'i" -> "hawaii".
 */
export function normalizeSchoolName(s: any): string {
  return String(s ?? "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]/g, "");
}

/**
 * Nicknames a language model reaches for that are not what CFBD calls the
 * school. Every one of these is still checked against the `teams` table before
 * it is used — an alias whose target is not in the database is discarded like
 * any other unmatched name, so this list can never invent a school either.
 */
const SCHOOL_ALIASES: Record<string, string> = {
  olemiss: "Mississippi",
  missstate: "Mississippi State",
  pitt: "Pittsburgh",
  appstate: "Appalachian State",
  uconn: "Connecticut",
  umass: "Massachusetts",
  louisianalafayette: "Louisiana",
  ullafayette: "Louisiana",
  ulmonroe: "Louisiana Monroe",
  miamiohio: "Miami (OH)",
  miamifl: "Miami",
  miamiflorida: "Miami",
  southernmiss: "Southern Mississippi",
  usf: "South Florida",
  csu: "Colorado State",
  hawaii: "Hawai'i",
  saintfrancis: "St. Francis",
  texasam: "Texas A&M",
  ncstate: "NC State",
  northcarolinastate: "NC State",
  sanjosestate: "San José State",
};

export interface SchoolIndex {
  /** normalised name -> canonical `teams.school` */
  byNorm: Map<string, string>;
}

export function buildSchoolIndex(schools: Array<string | { school: string }>): SchoolIndex {
  const byNorm = new Map<string, string>();
  for (const s of schools || []) {
    const name = typeof s === "string" ? s : s?.school;
    const canonical = String(name || "").trim();
    if (!canonical) continue;
    byNorm.set(normalizeSchoolName(canonical), canonical);
  }
  return { byNorm };
}

/**
 * Match one name the AI produced against the real team list. Returns the
 * canonical `teams.school` string or null.
 *
 * NULL MEANS DROP THE ROW. That is the entire contract. Four attempts, each
 * strictly narrower than a guess:
 *   1. exact, normalised
 *   2. a known nickname, still validated against the index
 *   3. "Ohio St" / "Ohio St." -> "Ohio State"
 *   4. a UNIQUE prefix match — unique or nothing, because "Miami" matching
 *      both Miami and Miami (OH) is exactly the ambiguity that produces a
 *      fabricated ranking.
 */
export function matchSchool(name: any, index: SchoolIndex): string | null {
  const norm = normalizeSchoolName(name);
  if (!norm) return null;

  const exact = index.byNorm.get(norm);
  if (exact) return exact;

  const alias = SCHOOL_ALIASES[norm];
  if (alias) {
    const viaAlias = index.byNorm.get(normalizeSchoolName(alias));
    if (viaAlias) return viaAlias;
  }

  if (norm.endsWith("st")) {
    const expanded = index.byNorm.get(norm + "ate");
    if (expanded) return expanded;
  }

  const prefixed: string[] = [];
  for (const [k, v] of index.byNorm) {
    if (k.startsWith(norm) || norm.startsWith(k)) prefixed.push(v);
    if (prefixed.length > 1) break;
  }
  return prefixed.length === 1 ? prefixed[0] : null;
}

// ===========================================================================
// PURE CORE — the context the AI is shown, which the ranking never uses
//
// The model ranks on résumé. The AI is asked for an INDEPENDENT opinion, and
// an opinion is only ever as good as what the opinion-holder knows — and this
// one knows nothing whatsoever about 2026, because 2026 happened after it was
// trained. Every fact it has arrives in the prompt. Until now the prompt
// carried record, SoS, SP+, FPI and a results list, while the same database
// held returning production, roster talent, recruiting classes and a betting
// market that reprices every three hours. That data was collected for other
// features and then thrown away at the prompt boundary.
//
// Nothing below is read by scoreTeams(), buildBracket() or anything that
// orders a team. It changes what the model is TOLD, never what the ranking
// SAYS — the two rankings have to stay independently produced or the
// disagreement, which is the whole feature, means nothing.
//
// THE RULE FOR EVERY FIELD HERE: MISSING RENDERS AS ABSENT. A team with no
// ff_team_context row prints no context line at all. It never prints
// "Talent 0", "Recr #0" or "RetProd N/A", because an invented number is
// strictly worse than silence: the model cannot tell our zero from a real
// one, and it will rank a team down for a fact nobody measured.
// ===========================================================================

/**
 * `ff_team_context` — the roster half of the picture, per team.
 *
 * Written by the fantasy scout cron (`refreshTeamContext` in
 * routes/fantasyScout.ts) for all of FBS, and until now read only by the
 * fantasy pages.
 */
export interface TeamContext {
  /** 247-style talent composite, ~500-1000. Kept only to derive the rank. */
  talent: number | null;
  /** 1 = most talented roster AMONG TEAMS THAT HAVE A FIGURE. Never a fallback. */
  talentRank: number | null;
  /** Percentage of last season's PPA returning, 0-100. */
  returningPpa: number | null;
  /** Percentage of last season's usage returning, 0-100. */
  returningUsage: number | null;
}

/**
 * CFBD's `/player/returning` gives percentPPA and usage as fractions (0.68),
 * but the column is a bare REAL and nothing enforces that, so both scales are
 * accepted and anything outside 0-100 is discarded rather than printed.
 *
 * Zero is treated as MISSING, not as "0% returning". No FBS team returns
 * exactly none of its production; a 0 in this column is an ingest that wrote a
 * null as a number, and printing it would tell the model a top-10 roster has
 * been gutted.
 */
function asPercent(v: any): number | null {
  const n = nullableNum(v);
  if (n === null || !Number.isFinite(n) || n <= 0) return null;
  const pct = n <= 1.5 ? n * 100 : n;
  return pct > 100 ? null : Math.round(pct);
}

/**
 * Index `ff_team_context` rows by school, deriving the talent RANK.
 *
 * The rank is derived here rather than printed raw because the composite is a
 * ~500-1000 number that means nothing without the rest of the field around it:
 * "Talent 892" tells a ranker nothing, "Talent #4" tells it everything.
 *
 * Teams with no talent figure are left OUT of the ranking rather than sorted
 * to the bottom of it. A missing row is not a bad roster, and a team ranked
 * 138th of 138 for talent because its row never loaded is exactly the
 * fabricated fact this whole section exists to avoid.
 */
export function buildTeamContextIndex(
  rows: Array<{ team?: any; talent?: any; returning_ppa?: any; returning_usage?: any }>,
): Map<string, TeamContext> {
  const out = new Map<string, TeamContext>();
  const talents: Array<{ school: string; talent: number }> = [];

  for (const r of rows || []) {
    const school = String(r?.team || "").trim();
    if (!school || out.has(school)) continue;
    const talent = nullableNum(r?.talent);
    const usable = talent !== null && talent > 0 ? talent : null;
    out.set(school, {
      talent: usable,
      talentRank: null,
      returningPpa: asPercent(r?.returning_ppa),
      returningUsage: asPercent(r?.returning_usage),
    });
    if (usable !== null) talents.push({ school, talent: usable });
  }

  // Name breaks ties so the rank is deterministic run to run, exactly as
  // computePowerRatings() does — a rank that flickers is a delta nobody can
  // explain.
  talents.sort((a, b) => b.talent - a.talent || a.school.localeCompare(b.school));
  talents.forEach((t, i) => {
    const row = out.get(t.school);
    if (row) row.talentRank = i + 1;
  });
  return out;
}

/**
 * One remaining (not yet completed) game carrying a betting line.
 *
 * `spread` is the HOME team's number under the CFBD convention this codebase
 * already documents in routes/pickem.ts: **negative means the home team is
 * favoured**. Getting that backwards would invert every judgement built on it,
 * so it is stated in three places and tested in one.
 *
 * Neutral sites need no special case. The spread is always the home-LISTED
 * team's line whether or not the game is at their stadium, and "favoured by 8"
 * means the same thing in Atlanta as it does at home.
 */
export interface MarketLine {
  homeTeam: string;
  awayTeam: string;
  spread: number | null;
}

/** What the betting market expects of one team's REMAINING schedule. */
export interface MarketOutlook {
  /** Remaining games that have a line at all. Games without one are not counted. */
  games: number;
  /** How many of those the market makes this team the favourite in. */
  favored: number;
  /** Mean spread FROM THIS TEAM'S SIDE: negative = favoured by that many points. */
  avgSpread: number;
}

/**
 * The market's opinion of every team's remaining season, in one pass.
 *
 * WHY THIS IS IN THE PROMPT AT ALL: the betting market is the sharpest single
 * estimate of team quality that exists, it is priced by people with money at
 * risk, and it repriced three hours ago. SP+ and FPI are recomputed weekly and
 * a language model's own prior is two years stale. When the market makes a
 * team a two-touchdown favourite in six of its last seven games, that is a
 * fact about how good the team is right now, and no other field in the digest
 * carries it.
 *
 * It describes what is COMING rather than what has happened, which is the one
 * thing a résumé can never say — and it is deliberately not fed into
 * scoreTeams(), because the committee ranks what a team has done.
 */
export function summariseMarket(lines: MarketLine[]): Map<string, MarketOutlook> {
  const acc = new Map<string, { games: number; favored: number; total: number }>();

  const add = (team: any, teamSpread: number) => {
    const key = String(team || "").trim();
    if (!key) return;
    let a = acc.get(key);
    if (!a) { a = { games: 0, favored: 0, total: 0 }; acc.set(key, a); }
    a.games += 1;
    a.total += teamSpread;
    // Exactly 0.0 is a pick'em: a real line, and a favourite of neither side.
    if (teamSpread < 0) a.favored += 1;
  };

  for (const l of lines || []) {
    const s = nullableNum(l?.spread);
    if (s === null) continue;                    // no line = no opinion, not a zero
    const home = String(l?.homeTeam || "").trim();
    const away = String(l?.awayTeam || "").trim();
    if (!home || !away) continue;
    add(home, s);
    add(away, -s);                               // flip the sign for the road team
  }

  const out = new Map<string, MarketOutlook>();
  for (const [team, a] of acc) {
    if (!a.games) continue;
    out.set(team, { games: a.games, favored: a.favored, avgSpread: round1(a.total / a.games) });
  }
  return out;
}

/** Last-N form against the season as a whole. */
export interface RecentForm {
  /** How many games are actually in the window. */
  window: number;
  wins: number;
  losses: number;
  /** Mean scoring margin over the window, signed from this team's side. */
  marginAvg: number;
  /** Mean scoring margin over every completed game, for the comparison. */
  seasonMarginAvg: number;
}

/**
 * The last three games beside the season to date.
 *
 * A season average flattens a trend into a single number: a team that lost
 * twice in September and has since beaten three ranked opponents reads
 * identically to one that did the reverse. The committee explicitly says it
 * watches teams improve. The season average cannot show that; two numbers side
 * by side can.
 *
 * Returns NULL when the window is the whole season, because "the last three
 * games went +11.2 a game, and so did the season" is not a trend, it is the
 * same fact printed twice — and a reader (human or model) will infer a
 * comparison from it that was never there.
 */
export function recentForm(games: TeamGame[], window = 3): RecentForm | null {
  const gs = (games || []).slice().sort((a, b) => a.week - b.week);
  if (gs.length <= window) return null;
  const last = gs.slice(-window);
  const mean = (arr: TeamGame[]) =>
    arr.reduce((s, g) => s + (num(g.pointsFor) - num(g.pointsAgainst)), 0) / arr.length;
  return {
    window: last.length,
    wins: last.filter(g => g.won).length,
    losses: last.filter(g => !g.won).length,
    marginAvg: round1(mean(last)),
    seasonMarginAvg: round1(mean(gs)),
  };
}

/** Everything the digest says about one team. Facts only — no ranking, no score. */
export interface DigestTeam {
  school: string;
  conference: string | null;
  wins: number;
  losses: number;
  sosRank: number | null;
  sp: number | null;
  spRank: number | null;
  fpi: number | null;
  fpiRank: number | null;
  /**
   * Opponent-adjusted net efficiency and its rank within the digest pool.
   * Both null together when the advanced-stats table has no usable row.
   */
  advNet: number | null;
  advRank: number | null;
  /** All four below are null when the row behind them is missing. Never 0. */
  talentRank: number | null;
  returningPpa: number | null;
  returningUsage: number | null;
  recruitRank: number | null;
  market: MarketOutlook | null;
  form: RecentForm | null;
  results: string[];
}

/** The extra tables the digest reads. All optional: any of them may be empty. */
export interface DigestExtras {
  context?: Map<string, TeamContext>;
  /** Recruiting class rank for this season, by school. */
  recruiting?: Map<string, number>;
  market?: Map<string, MarketOutlook>;
}

/**
 * The compact factual digest.
 *
 * WHAT IS DELIBERATELY ABSENT: the model's own ranking, its composite score,
 * and any ordering that encodes an opinion. The 60 teams described are chosen
 * by ratings (the prompt has to be bounded somehow) but are then listed
 * ALPHABETICALLY, so position in the list says nothing. The point of this
 * feature is a disagreement worth looking at; a digest that hands over the
 * answer produces agreement worth nothing.
 */
export function buildDigest(
  scored: ScoreResult, teams: TeamInput[], games: GameInput[],
  power: Map<string, PowerEntry>, extras: DigestExtras = {},
): DigestTeam[] {
  const byTeam = new Map<string, TeamGame[]>();
  const cfg = DEFAULT_CFP_CONFIG;
  const split = splitGamesByTeam(games, power, cfg);
  for (const [k, v] of split) byTeam.set(k, v);

  const teamByName = new Map(teams.map(t => [String(t.school).trim(), t]));
  const pool = scored.teams
    .slice()
    .sort((a, b) => a.powerRank - b.powerRank)
    .slice(0, AI_DIGEST_TEAMS)
    .map(t => {
      const src = teamByName.get(t.school);
      const all = byTeam.get(t.school) || [];
      const gs = all.slice().sort((a, b) => b.week - a.week).slice(0, AI_DIGEST_RESULTS);
      // `?? null` throughout, never `?? 0`: an absent row has to reach the
      // renderer as absent so the renderer can leave it out.
      const ctx = extras.context?.get(t.school);
      return {
        school: t.school,
        conference: t.conference,
        wins: t.wins,
        losses: t.losses,
        sosRank: t.sosRank,
        sp: src?.sp ?? null,
        spRank: src?.spRank ?? null,
        fpi: src?.fpi ?? null,
        fpiRank: src?.fpiRank ?? null,
        advNet: src?.advNet ?? null,
        advRank: null,   // filled below, once the whole pool is known
        talentRank: ctx?.talentRank ?? null,
        returningPpa: ctx?.returningPpa ?? null,
        returningUsage: ctx?.returningUsage ?? null,
        recruitRank: extras.recruiting?.get(t.school) ?? null,
        market: extras.market?.get(t.school) ?? null,
        // Form is computed from the FULL game list, not the 12 shown, so the
        // "season" half of the comparison is genuinely the season.
        form: recentForm(all),
        results: gs.map(g => {
          const site = g.site === "away" ? "at" : g.site === "neutral" ? "vs (neutral)" : "vs";
          return `${g.won ? "W" : "L"} ${g.pointsFor}-${g.pointsAgainst} ${site} ${g.opponent}`;
        }),
      } as DigestTeam;
    });

  // Adjusted-efficiency rank is computed across the digest pool, not the whole
  // country, and the legend says so. Ranking 50 teams against 133 would print
  // "#41 of 50" as if it were "#41 nationally", which reads worse than it is.
  const ranked = pool
    .filter(d => d.advNet != null)
    .sort((a, b) => (b.advNet as number) - (a.advNet as number));
  ranked.forEach((d, i) => { d.advRank = i + 1; });

  pool.sort((a, b) => a.school.localeCompare(b.school));
  return pool;
}

/**
 * The second line of a team's block: roster, market and trend.
 *
 * Returns NULL when we know none of it, and the caller then prints no line at
 * all rather than an empty label. Each bit is independently omissible — a team
 * can have a recruiting rank and no returning-production row, and it prints
 * exactly the one it has.
 *
 * It is one line of abbreviations rather than four labelled lines because the
 * digest is fifty teams wide and every label is paid for fifty times. The
 * abbreviations are expanded once, in the prompt's legend.
 */
function contextLine(d: DigestTeam): string | null {
  const bits: string[] = [];

  // Returning production leads because it is the most predictive preseason
  // signal in the sport and the one thing a model trained before this season
  // could not possibly infer from its own knowledge.
  // `!= null` and not `!== null`: an undefined field is just as absent as a
  // null one, and "RetProd undefined%" is the exact class of output this whole
  // section exists to make impossible.
  if (d.returningPpa != null && d.returningUsage != null) {
    bits.push(`RetProd ${d.returningPpa}%/${d.returningUsage}%`);
  } else if (d.returningPpa != null) {
    bits.push(`RetProd ${d.returningPpa}% PPA`);
  } else if (d.returningUsage != null) {
    bits.push(`RetProd ${d.returningUsage}% usage`);
  }

  if (d.advNet != null) {
    bits.push(`AdjEff ${signed1(d.advNet * 100)}${d.advRank != null ? ` (#${d.advRank})` : ""}`);
  }
  if (d.talentRank != null) bits.push(`Talent #${d.talentRank}`);
  if (d.recruitRank != null) bits.push(`Recr #${d.recruitRank}`);
  if (d.market) {
    bits.push(`Mkt fav ${d.market.favored}/${d.market.games} rem, avg ${signed1(d.market.avgSpread)}`);
  }
  if (d.form) {
    bits.push(`L3 ${d.form.wins}-${d.form.losses} ${signed1(d.form.marginAvg)}/g vs ${signed1(d.form.seasonMarginAvg)} season`);
  }

  return bits.length ? bits.join(" | ") : null;
}

export function digestToText(digest: DigestTeam[]): string {
  return digest.map(d => {
    const bits = [`${d.school} (${d.conference || "Independent"}) ${d.wins}-${d.losses}`];
    if (d.sosRank) bits.push(`SoS rank ${d.sosRank}`);
    if (d.sp !== null) bits.push(`SP+ ${round2(d.sp)}${d.spRank ? ` (#${d.spRank})` : ""}`);
    if (d.fpi !== null) bits.push(`FPI ${round2(d.fpi)}${d.fpiRank ? ` (#${d.fpiRank})` : ""}`);
    const head = bits.join(" | ");
    const ctx = contextLine(d);
    const results = d.results.length ? d.results.join("; ") : "no games played yet";
    return `${head}${ctx ? `\nContext: ${ctx}` : ""}\nResults: ${results}`;
  }).join("\n\n");
}

/**
 * The system prompt, verbatim. Reproduced in CFP-MODEL-NOTES.md — if you change
 * it here, change it there, because the notes are what anyone comparing the two
 * rankings will read to understand why they differ.
 */
export const AI_SYSTEM_PROMPT =
  "You are a College Football Playoff selection committee member. You rank teams on their " +
  "body of work: who they beat, who they lost to, where the games were played, and how hard " +
  "their schedule has been. You forgive a close loss to an elite team and you punish a loss " +
  "to a bad one. You do not reward running up the score.\n" +
  "You are specific. You cite numbers rather than adjectives, and you never write the " +
  "same sentence about two different teams — if you cannot say something distinct about a " +
  "team, you have not thought hard enough about why it is ranked where it is.\n" +
  "You reply with JSON and nothing else. No preamble, no explanation, no markdown fences.";

/** The user prompt. Verbatim in CFP-MODEL-NOTES.md alongside the system prompt. */
export function buildAiPrompt(season: number, week: number, weeksPlayed: number, digestText: string): string {
  const stage = weeksPlayed === 0
    ? "No games have been played yet. Rank on returning talent, ratings and reputation, and say so in your reasons."
    : `${weeksPlayed} week(s) of games have been played. Rank on the body of work so far, not on reputation.`;

  // The legend is emitted ONE LINE PER FIELD THAT ACTUALLY APPEARS. Explaining
  // "Mkt" in a preseason prompt where no team has a remaining-game line yet is
  // a hundred tokens spent teaching the model about a field it will never see,
  // and a model told to expect a field it cannot find will hunt for it.
  const legend: string[] = [];
  if (digestText.includes("RetProd")) {
    legend.push(
      "- RetProd a%/b% = the share of last season's production this team returns:",
      "  a = percent of PPA (points added), b = percent of usage. Higher = more of",
      "  last year's team is still on the field. This is the strongest single",
      "  predictor of a team's level there is, and you have no other source for it.",
    );
  }
  if (digestText.includes("AdjEff")) {
    legend.push(
      "- AdjEff s (#n) = opponent-adjusted net efficiency: points added per play on",
      "  offence minus points added per play allowed on defence, scaled by 100, with",
      "  the team's rank among the teams listed here. Higher is better. Unlike raw",
      "  stats this already accounts for who the team played, so a big number against",
      "  a hard schedule is real rather than a product of weak opposition.",
    );
  }
  if (digestText.includes("Talent #")) {
    legend.push("- Talent #n = national rank of the roster's recruiting-composite talent, 1 = best.");
  }
  if (digestText.includes("Recr #")) {
    legend.push(`- Recr #n = national rank of this team's ${season} recruiting class, 1 = best.`);
  }
  if (digestText.includes("Mkt fav")) {
    legend.push(
      "- Mkt fav x/y rem, avg s = the betting market on this team's REMAINING games:",
      "  it makes them the favourite in x of the y unplayed games that have a line,",
      "  at an average spread of s FROM THEIR SIDE — negative means favoured by that",
      "  many points, positive means underdog. This is a live market, not a rating.",
    );
  }
  if (digestText.includes("L3 ")) {
    legend.push(
      "- L3 w-l m/g vs s season = record and average scoring margin over the last three",
      "  games, against the same average across the whole season. When the two differ,",
      "  the team is trending; the season figure alone hides that.",
    );
  }

  return [
    `Season ${season}, week ${week}. ${stage}`,
    "",
    "Below is every fact I have about the teams in contention: conference, record,",
    "strength-of-schedule rank (1 = hardest), SP+ and FPI ratings with their national",
    "ranks, and each team's results. In SP+, a higher overall rating is better.",
    "The teams are listed alphabetically; the order carries no information.",
    ...(legend.length ? [
      "",
      "In the Context line:",
      ...legend,
      "",
      "A Context line carries only the facts we actually have, and a team with none",
      "of them has no Context line at all. A missing field means we do not know it,",
      "not that it is zero — judge that team on what is there.",
    ] : []),
    "",
    digestText,
    "",
    "Rank the best 25 teams. Reply with a JSON array of exactly 25 objects and nothing else:",
    '[{"rank":1,"school":"Exact School Name","reason":"one short sentence"}]',
    "",
    "Rules:",
    "- Use the school names exactly as they are spelled above. Do not invent teams.",
    "- Every school you name must be one of the schools listed above.",
    "- `rank` must run 1 to 25 with no gaps and no repeats.",
    "- Output only the JSON array. No markdown, no code fences, no commentary.",
    "",
    "The `reason` field is the part people read, so it has to earn its place:",
    "- One sentence, under 140 characters.",
    "- It MUST cite at least one specific number from that team's line above —",
    "  its SP+ rank, its FPI rank, its SoS rank, its record, or a named opponent.",
    "  \"Strong returning talent\" tells the reader nothing they did not already know.",
    "- Every reason must be DIFFERENT. If two teams look alike, name the thing that",
    "  separates them, and say why one is ahead of the other.",
    "- Never reuse a phrase across two teams. Twenty-five teams, twenty-five distinct",
    "  sentences. A reason that would be equally true of another team is a wasted line.",
    "- Say what is WRONG with a team too. A team ranked 20th has a flaw worth naming.",
    "",
    "Bad:  \"High SP+ rating and strong returning talent.\"   (true of everyone)",
    "Good: \"SP+ 3rd but FPI only 19th — the ratings disagree about this one.\"",
    "Good: \"Toughest schedule played (SoS 4th) and the only loss came at #1.\"",
  ].join("\n");
}

/**
 * How repetitive is a set of AI reasons?
 *
 * The first version of this prompt produced "High SP+ rating and strong returning
 * talent" for eight different teams — valid JSON, correct ranks, and completely
 * worthless to read. Ranking quality and reason quality fail independently, so
 * the reasons get measured separately rather than assumed good because the JSON
 * parsed.
 *
 * Compares on a normalised fingerprint (lowercased, punctuation and digits
 * stripped) so "SP+ 3rd, elite defence" and "SP+ 7th, elite defence" count as
 * the same sentence — which, as a piece of writing, they are.
 */
export function reasonDiversity(rows: Array<{ school?: string; reason?: string | null }>): {
  total: number; distinct: number; ratio: number; worstPhrase: string | null; repeated: string[];
} {
  const fingerprints = new Map<string, string[]>();
  let total = 0;
  for (const r of rows || []) {
    const raw = String(r?.reason ?? "").trim();
    if (!raw) continue;
    total++;
    // Strip the ordinal SUFFIX with its digits, not just the digits: otherwise
    // "3rd" leaves "rd" and "7th" leaves "th", and two sentences that differ
    // only by a number score as distinct — the exact repetition being hunted.
    const fp = raw
      .toLowerCase()
      .replace(/\b\d+(?:st|nd|rd|th)?\b/g, " ")
      .replace(/[^a-z ]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!fingerprints.has(fp)) fingerprints.set(fp, []);
    fingerprints.get(fp)!.push(String(r?.school ?? ""));
  }
  let worstPhrase: string | null = null;
  let worstCount = 1;
  const repeated: string[] = [];
  for (const [fp, schools] of fingerprints) {
    if (schools.length > 1) {
      repeated.push(`${schools.length}x "${fp.slice(0, 60)}"`);
      if (schools.length > worstCount) { worstCount = schools.length; worstPhrase = fp; }
    }
  }
  const distinct = fingerprints.size;
  return { total, distinct, ratio: total ? distinct / total : 1, worstPhrase, repeated };
}

/**
 * Best-effort row extraction for the diversity check, which runs BEFORE the
 * strict validation. It must never throw — a malformed reply just scores as
 * zero reasons and falls through to the real validator for a proper error.
 */
export function coerceRows(response: any): Array<{ school?: string; reason?: string | null }> {
  const payload = typeof response === "string" ? response
    : response?.response ?? response?.result?.response ?? response?.output_text ?? response;
  let arr: any = null;
  if (Array.isArray(payload)) arr = payload;
  else if (payload && typeof payload === "object") {
    arr = payload.rankings ?? payload.teams ?? payload.top25 ?? extractJsonArray(JSON.stringify(payload));
  } else arr = extractJsonArray(payload);
  return Array.isArray(arr) ? arr.filter(x => x && typeof x === "object") : [];
}

/** Below this, the reasons are filler and worth one retry. */
export const MIN_REASON_DIVERSITY = 0.7;

/** A promise that loses to the clock. Workers AI has no abort signal we can rely on. */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then(
      v => { clearTimeout(timer); resolve(v); },
      e => { clearTimeout(timer); reject(e); },
    );
  });
}

/** Pull the first JSON array out of whatever the model actually said. */
export function extractJsonArray(text: any): any[] | null {
  let s = String(text ?? "").trim();
  if (!s) return null;
  // Models fence their JSON no matter how firmly you ask them not to.
  s = s.replace(/^```(?:json)?/i, "").replace(/```\s*$/, "").trim();
  const start = s.indexOf("[");
  const end = s.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(s.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface ValidatedAiEntry {
  rank: number;
  school: string;
  reason: string;
}

export interface AiValidation {
  entries: ValidatedAiEntry[];
  /** Names the AI produced that matched no FBS team. These were DROPPED. */
  dropped: string[];
  /** Names that matched a team already in the list. Also dropped. */
  duplicates: string[];
}

/**
 * Validate the AI's answer against reality.
 *
 * Nothing leaves this function that is not a real school in the `teams` table.
 * Ranks are re-derived 1..n after dropping, so a partial ranking is a clean
 * 1..18 rather than a list with holes in it. Clamped to 25 whatever the model
 * decided to send.
 */
export function validateAiRanking(raw: any[], index: SchoolIndex, limit = 25): AiValidation {
  const entries: ValidatedAiEntry[] = [];
  const dropped: string[] = [];
  const duplicates: string[] = [];
  const used = new Set<string>();

  // Trust the model's intended order where it gave one, but never trust it to
  // be complete or gap-free — the rank we store is the position in this list.
  const sorted = (Array.isArray(raw) ? raw : [])
    .filter(e => e && typeof e === "object")
    .map((e, i) => ({ e, order: nullableNum((e as any).rank) ?? i + 1000 }))
    .sort((a, b) => a.order - b.order)
    .map(x => x.e);

  for (const e of sorted) {
    if (entries.length >= limit) break;
    const rawName = (e as any).school ?? (e as any).team ?? (e as any).name;
    const canonical = matchSchool(rawName, index);
    if (!canonical) { dropped.push(String(rawName ?? "(missing)").slice(0, 60)); continue; }
    if (used.has(canonical)) { duplicates.push(canonical); continue; }
    used.add(canonical);
    const reason = String((e as any).reason ?? "").replace(/\s+/g, " ").trim().slice(0, REASON_MAX);
    entries.push({ rank: entries.length + 1, school: canonical, reason });
  }

  return { entries, dropped, duplicates };
}

/**
 * The Workers AI ranking. Source 'ai'.
 *
 * THIS FUNCTION CANNOT THROW. Every failure path — AI disabled, no binding, a
 * timeout, prose instead of JSON, twenty-five hallucinated schools — ends in a
 * `cfp_runs` row with status 'error' or 'skipped' and a clean return. The
 * model ranking was written before this ran and is not touched by anything
 * here.
 *
 * `score` is stored NULL for AI rows: the AI does not produce a composite and
 * inventing one would make the two sources look more comparable than they are.
 * `wins`, `losses` and `sos_rank` come from OUR data, not the AI's, so the
 * page can show the same facts beside both rankings.
 */
export async function computeAiRanking(env: Env, season: number, week: number): Promise<CfpRunResult> {
  const started = Date.now();
  const db = env.DB;
  const src = "ai" as const;
  const fail = async (status: "error" | "skipped", detail: string, model: string | null): Promise<CfpRunResult> => {
    const ms = Date.now() - started;
    if (status === "error") console.error(`[cfp] ai week ${week}: ${detail}`);
    else console.log(`[cfp] ai week ${week}: skipped — ${detail}`);
    await logRun(db, season, week, src, status, model, ms, detail);
    return { source: src, season, week, status, ranked: 0, ms, detail };
  };

  let cfg: CfpConfig;
  try {
    cfg = await loadCfpConfig(db);
  } catch (e) {
    return fail("error", `config unreadable: ${String((e as any)?.message || e)}`, null);
  }

  if (!cfg.aiEnabled) return fail("skipped", "ai_enabled is 0 in cfp_config", cfg.aiModel);
  if (!env.AI) return fail("skipped", "no AI binding on this Worker (add it to wrangler.jsonc)", cfg.aiModel);

  try {
    const data = await loadSeasonData(env, season, week);
    if (!data.teams.length) return fail("error", "no FBS teams in the local database", cfg.aiModel);

    // Our own scoring run, used ONLY for the facts in the digest: record, SoS
    // rank, and which 60 teams are worth describing. The AI is never shown the
    // rank or the score it produced.
    const scored = scoreTeams({ season, week, teams: data.teams, games: data.games, config: cfg });
    const power = computePowerRatings(data.teams, data.weeksPlayed);
    const digest = buildDigest(scored, data.teams, data.games, power, {
      context: data.context, recruiting: data.recruiting, market: data.market,
    });
    if (!digest.length) return fail("error", "digest was empty; nothing to rank", cfg.aiModel);

    const prompt = buildAiPrompt(season, week, data.weeksPlayed, digestToText(digest));

    // The Ai binding types `run()` against the STATIC model catalogue, and our
    // model id is a string out of cfp_config that can be changed without a
    // deploy. The cast is the price of that; the response is treated as
    // untrusted either way, which is the part that actually matters.
    const ai = env.AI as any;
    const askAi = (userPrompt: string, temperature: number) => withTimeout(
      ai.run(cfg.aiModel, {
        messages: [
          { role: "system", content: AI_SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ],
        max_tokens: 2600,
        temperature,
      }),
      AI_TIMEOUT_MS,
      `Workers AI (${cfg.aiModel})`,
    );

    let response: any;
    try {
      response = await askAi(prompt, 0.2);
    } catch (e) {
      return fail("error", `AI call failed: ${String((e as any)?.message || e)}`, cfg.aiModel);
    }

    // Ranking quality and REASON quality fail independently. A reply can parse
    // cleanly, rank correctly, and still say "high SP+ and strong returning
    // talent" about eight teams — which is what the first version of this
    // prompt did. Measure the reasons, and if they are filler, spend one more
    // call at a higher temperature with the offending phrase quoted back.
    let retried = false;
    let diversity = reasonDiversity(coerceRows(response));
    if (diversity.total >= 10 && diversity.ratio < MIN_REASON_DIVERSITY) {
      retried = true;
      const nudge = [
        prompt,
        "",
        "IMPORTANT — your previous attempt was rejected.",
        `You wrote the same sentence about ${diversity.repeated.length} group(s) of teams` +
          (diversity.worstPhrase ? `, worst of all: "${diversity.worstPhrase}".` : "."),
        "A reason that would be equally true of another team is worthless. Write 25",
        "different sentences, each citing a number from that team's own line.",
      ].join("\n");
      try {
        const second = await askAi(nudge, 0.5);
        const secondDiv = reasonDiversity(coerceRows(second));
        // Keep whichever attempt reads better, not simply the newer one.
        if (secondDiv.ratio > diversity.ratio) { response = second; diversity = secondDiv; }
      } catch {
        // The first answer stands. A retry failing is not worth losing a ranking over.
      }
    }

    // Workers AI does not always hand back a string. Depending on the model and
    // whether structured output kicks in, `.response` can already BE the parsed
    // array — and String()-ing that yields "[object Object],[object Object]",
    // which then fails to parse and looks like the model misbehaved when it did
    // exactly what was asked. Check for the parsed shapes first, and fall back
    // to JSON.stringify rather than String() so even an unexpected wrapper
    // object still contains a findable array.
    const payload =
      typeof response === "string"
        ? response
        : (response as any)?.response
          ?? (response as any)?.result?.response
          ?? (response as any)?.output_text
          ?? response;

    let raw: any[] | null = null;
    if (Array.isArray(payload)) {
      raw = payload;
    } else if (payload && typeof payload === "object") {
      // Some models wrap the list, e.g. { rankings: [...] } or { teams: [...] }.
      const wrapped = (payload as any).rankings ?? (payload as any).teams ?? (payload as any).top25;
      raw = Array.isArray(wrapped) ? wrapped : extractJsonArray(JSON.stringify(payload));
    } else {
      raw = extractJsonArray(payload);
    }

    if (!raw) {
      const shape = Array.isArray(payload) ? "array"
        : payload && typeof payload === "object" ? `object{${Object.keys(payload as any).slice(0, 6).join(",")}}`
        : typeof payload;
      const peek = typeof payload === "string" ? payload.slice(0, 200) : JSON.stringify(payload).slice(0, 200);
      return fail("error", `AI returned no parsable JSON array (shape: ${shape}); first 200 chars: ${peek}`, cfg.aiModel);
    }

    const index = buildSchoolIndex(data.teams.map(t => t.school));
    const { entries, dropped, duplicates } = validateAiRanking(raw, index, 25);
    if (!entries.length) {
      return fail("error", `every school the AI named was unmatched: ${dropped.slice(0, 10).join(", ")}`, cfg.aiModel);
    }

    // Facts come from our data, never the AI's.
    const factsBySchool = new Map(scored.teams.map(t => [t.school, t]));
    const previous = await loadPreviousRanks(db, season, week, src);
    const prevBySchool = new Map(previous.map(p => [p.school, p.rank]));
    const confOf = data.conferenceOf;
    const ts = nowSec();

    await db.prepare(`DELETE FROM cfp_rankings WHERE season = ? AND week = ? AND source = ?`)
      .bind(season, week, src).run();
    await writeChunked(db, entries.map(e => {
      const facts = factsBySchool.get(e.school);
      const prev = prevBySchool.has(e.school) ? prevBySchool.get(e.school)! : null;
      return db.prepare(
        `INSERT INTO cfp_rankings
           (season, week, source, rank, school, conference, score, prev_rank, delta,
            wins, losses, sos_rank, reason, updated_at)
         VALUES (?,?,?,?,?,?,NULL,?,?,?,?,?,?,?)`
      ).bind(
        season, week, src, e.rank, e.school, confOf.get(e.school) ?? null,
        prev, prev === null ? null : prev - e.rank,
        facts?.wins ?? 0, facts?.losses ?? 0, facts?.sosRank ?? null,
        e.reason || "(no reason given)", ts,
      );
    }), "ai rankings");

    const shortfall = 25 - entries.length;
    const detail = JSON.stringify({
      model: cfg.aiModel,
      stored: entries.length,
      shortfall: shortfall > 0 ? shortfall : 0,
      droppedUnmatched: dropped,
      droppedDuplicate: duplicates,
      digestTeams: digest.length,
      weeksPlayed: data.weeksPlayed,
      // Reason quality, recorded so a slide into filler is visible in the run
      // log rather than only to whoever happens to read the page that week.
      reasonDiversity: Math.round(diversity.ratio * 100) / 100,
      reasonRetried: retried,
      repeatedReasons: diversity.repeated.slice(0, 4),
    });
    const ms = Date.now() - started;
    await logRun(db, season, week, src, "ok", cfg.aiModel, ms, detail);
    if (shortfall > 0) {
      console.warn(`[cfp] ai week ${week}: stored ${entries.length}/25 — dropped ${dropped.length} unmatched, ${duplicates.length} duplicate`);
    } else {
      console.log(`[cfp] ai week ${week}: 25 stored, ${ms}ms, ${cfg.aiModel}`);
    }

    return {
      source: src, season, week, status: "ok",
      ranked: entries.length, ms, detail,
      top25: entries.map(e => ({ rank: e.rank, school: e.school, reason: e.reason })),
    };
  } catch (e) {
    // The catch-all. Anything at all that went wrong past this point is an AI
    // problem, and an AI problem is never allowed to be a CFP problem.
    return fail("error", `unhandled: ${String((e as any)?.stack || (e as any)?.message || e)}`.slice(0, 800), cfg.aiModel);
  }
}

// ===========================================================================
// I/O — driver and status, for the routes and the cron
// ===========================================================================

/**
 * Run one or both sources. The model ALWAYS runs first and its result is
 * returned even when the AI half fails, which is the ordering the whole design
 * depends on.
 */
export async function runCfp(
  env: Env, season: number, week: number, source: "model" | "ai" | "both" = "both",
): Promise<{ model?: CfpRunResult; ai?: CfpRunResult }> {
  const out: { model?: CfpRunResult; ai?: CfpRunResult } = {};
  if (source === "model" || source === "both") {
    out.model = await computeModelRanking(env, season, week);
  }
  if (source === "ai" || source === "both") {
    out.ai = await computeAiRanking(env, season, week);
  }
  return out;
}

/**
 * What `/api/cfp/meta` needs. `ready` is false until at least one game has been
 * played — before that the page should say "projection", not "ranking".
 */
export async function cfpMeta(env: Env, season: number) {
  const db = env.DB;
  const cfg = await loadCfpConfig(db);

  const played = await db.prepare(
    `SELECT COUNT(DISTINCT week) c, MAX(week) w FROM games
      WHERE season = ? AND season_type = ? AND completed = 1`
  ).bind(season, SEASON_TYPE).first<{ c: number; w: number | null }>().catch(() => null);

  const runs = await db.prepare(
    `SELECT source, MAX(done_at) done_at FROM cfp_runs WHERE season = ? GROUP BY source`
  ).bind(season).all<{ source: string; done_at: number }>().catch(() => ({ results: [] as any[] }));

  const lastRun: Record<string, number> = {};
  for (const r of (runs as any).results || []) lastRun[String(r.source)] = num(r.done_at);

  const weeksPlayed = num(played?.c);
  return {
    season,
    week: num(played?.w),
    weeksPlayed,
    ready: weeksPlayed > 0,
    lastRun,
    aiModel: cfg.aiModel,
    aiEnabled: cfg.aiEnabled,
  };
}

// ===========================================================================
// Explaining the disagreements
//
// Two rankings side by side is a comparison; two rankings plus an argument is
// a conversation. This is a THIRD pass, run after both rankings exist, in
// which the AI is shown where it differs from the model and asked to defend
// its own placement — including conceding when the model has the better case.
//
// It is deliberately separate from computeAiRanking(): the ranking must not
// depend on the explanation succeeding, and an explanation is worthless before
// there is something to explain.
// ===========================================================================

export const DISAGREEMENT_MIN_GAP = 3;
const MAX_EXPLAINED = 8;

export interface DisagreementRow {
  school: string; modelRank: number; aiRank: number; gap: number; favors: "model" | "ai";
  modelReason?: string | null; aiReason?: string | null; explanation?: string | null;
}

/** Pure: the gaps worth arguing about, biggest first. Unit-testable. */
export function findDisagreements(
  model: Array<{ school: string; rank: number; reason?: string | null }>,
  ai: Array<{ school: string; rank: number; reason?: string | null }>,
  minGap = DISAGREEMENT_MIN_GAP,
): DisagreementRow[] {
  const aiBy = new Map(ai.map(r => [r.school, r]));
  const out: DisagreementRow[] = [];
  for (const m of model) {
    const a = aiBy.get(m.school);
    if (!a) continue;                       // ranked by only one side: not a disagreement
    const gap = Math.abs(a.rank - m.rank);
    if (gap < minGap) continue;
    out.push({
      school: m.school, modelRank: m.rank, aiRank: a.rank, gap,
      favors: m.rank < a.rank ? "model" : "ai",
      modelReason: m.reason ?? null, aiReason: a.reason ?? null,
    });
  }
  return out.sort((x, y) => y.gap - x.gap || Math.min(x.modelRank, x.aiRank) - Math.min(y.modelRank, y.aiRank));
}

/**
 * How many shared opponents are worth printing for one pair of teams, most
 * recent first. Two conference rivals can share eight; the third-most-recent
 * one is not what anybody is arguing about, and eight teams make 28 pairs.
 */
const COMMON_OPP_PER_PAIR = 3;
/** Hard ceiling on the common-opponent block, so 28 pairs cannot flood the prompt. */
const COMMON_OPP_MAX_LINES = 36;

/** One game between two teams that are both in the disagreement set. */
export interface HeadToHeadResult {
  winner: string;
  loser: string;
  winnerPoints: number;
  loserPoints: number;
  week: number;
  /** From the WINNER's point of view. */
  site: "home" | "away" | "neutral";
}

/**
 * Every game played between the teams currently being argued about.
 *
 * This is the one piece of evidence that settles an argument outright, and the
 * explain prompt could not see it: it was handed each team's results
 * separately and had to notice that "L 24-27 vs Georgia" in one block and
 * "W 27-24 vs Alabama" in another were the same football game. Models do not
 * reliably notice that, and when they miss it they write an explanation that
 * ignores the result the reader is shouting about.
 *
 * Matching is case-insensitive but the CANONICAL spelling from `schools` is
 * returned, so the names in the prompt are the names the AI is required to
 * reply with.
 */
export function headToHeadAmong(schools: string[], games: GameInput[]): HeadToHeadResult[] {
  const canon = new Map<string, string>();
  for (const s of schools || []) {
    const name = String(s || "").trim();
    if (name) canon.set(name.toLowerCase(), name);
  }
  if (canon.size < 2) return [];

  const out: HeadToHeadResult[] = [];
  for (const g of games || []) {
    if (!isScored(g)) continue;
    const home = canon.get(String(g.homeTeam || "").trim().toLowerCase());
    const away = canon.get(String(g.awayTeam || "").trim().toLowerCase());
    if (!home || !away) continue;
    const hp = num(g.homePoints), ap = num(g.awayPoints);
    const homeWon = hp > ap;
    out.push({
      winner: homeWon ? home : away,
      loser: homeWon ? away : home,
      winnerPoints: homeWon ? hp : ap,
      loserPoints: homeWon ? ap : hp,
      week: num(g.week),
      site: g.neutralSite ? "neutral" : homeWon ? "home" : "away",
    });
  }
  return out.sort((a, b) => b.week - a.week);
}

/** One opponent both teams have played, with each side's result. */
export interface CommonOpponent {
  opponent: string;
  a: TeamGame;
  b: TeamGame;
}

/**
 * The opponents two teams share, most recently played first.
 *
 * THIS IS THE COMPARISON A COMMITTEE MEMBER ACTUALLY MAKES — "they both played
 * Auburn; one won by 11 on the road and the other lost at home" — and it was
 * the one comparison the prompt made impossible. The facts were technically
 * present, split across two teams' result lists in a 60-team block, and
 * expecting a model to cross-reference them is expecting it to do by accident
 * what we can do exactly.
 *
 * Where a pair has met the same opponent twice (a championship rematch), the
 * most recent meeting is the one carried: it is the one that describes the
 * teams as they are now.
 */
export function commonOpponents(
  aGames: TeamGame[], bGames: TeamGame[], limit = COMMON_OPP_PER_PAIR,
): CommonOpponent[] {
  const latest = (gs: TeamGame[]) => {
    const m = new Map<string, TeamGame>();
    for (const g of gs || []) {
      const opp = String(g?.opponent || "").trim();
      if (!opp) continue;
      const prev = m.get(opp);
      if (!prev || num(g.week) > num(prev.week)) m.set(opp, g);
    }
    return m;
  };

  const aBy = latest(aGames), bBy = latest(bGames);
  const out: CommonOpponent[] = [];
  for (const [opp, ag] of aBy) {
    const bg = bBy.get(opp);
    if (bg) out.push({ opponent: opp, a: ag, b: bg });
  }
  out.sort((x, y) =>
    Math.max(num(y.a.week), num(y.b.week)) - Math.max(num(x.a.week), num(x.b.week)) ||
    x.opponent.localeCompare(y.opponent));
  return limit > 0 ? out.slice(0, limit) : out;
}

/** `W 31-20 (away)` — compact enough to print 36 times. */
function resultBrief(g: TeamGame): string {
  return `${g.won ? "W" : "L"} ${num(g.pointsFor)}-${num(g.pointsAgainst)} (${g.site})`;
}

/**
 * The head-to-head and common-opponent block for the explain prompt.
 *
 * Returns "" when there is nothing to say, and the caller then adds no heading
 * — an empty "COMMON OPPONENTS:" heading invites the model to invent entries
 * for it, which is the one failure mode worse than not asking.
 */
export function buildComparisonText(
  schools: string[], games: GameInput[], byTeam: Map<string, TeamGame[]>,
  perPair = COMMON_OPP_PER_PAIR, maxLines = COMMON_OPP_MAX_LINES,
): string {
  const names = (schools || []).map(s => String(s || "").trim()).filter(Boolean);
  const blocks: string[] = [];

  const h2h = headToHeadAmong(names, games);
  if (h2h.length) {
    blocks.push([
      "HEAD-TO-HEAD between the teams above — they settled this on the field:",
      ...h2h.map(r =>
        `- ${r.winner} beat ${r.loser} ${r.winnerPoints}-${r.loserPoints}, week ${r.week}` +
        `${r.site === "neutral" ? " (neutral site)" : r.site === "away" ? ` (at ${r.loser})` : ` (at ${r.winner})`}.`),
    ].join("\n"));
  }

  const lines: string[] = [];
  let budget = maxLines;
  for (let i = 0; i < names.length && budget > 0; i++) {
    for (let j = i + 1; j < names.length && budget > 0; j++) {
      const shared = commonOpponents(byTeam.get(names[i]) || [], byTeam.get(names[j]) || [], perPair);
      if (!shared.length) continue;
      const take = shared.slice(0, budget);
      budget -= take.length;
      lines.push(
        `- ${names[i]} / ${names[j]}: ` +
        take.map(c => `${c.opponent} — ${names[i]} ${resultBrief(c.a)}, ${names[j]} ${resultBrief(c.b)}`).join("; "));
    }
  }
  if (lines.length) {
    blocks.push([
      "COMMON OPPONENTS — the same opponent, both results, which is the comparison",
      "the committee makes before any rating is consulted:",
      ...lines,
    ].join("\n"));
  }

  return blocks.join("\n\n");
}

/** Pure: the prompt. Kept separate so the wording is reviewable and testable. */
export function buildExplainPrompt(
  season: number, week: number, weeksPlayed: number,
  rows: DisagreementRow[], factsText: string, comparisonText = "",
): string {
  return [
    `Season ${season}, week ${week}. ${weeksPlayed === 0
      ? "No games have been played; both rankings are projections."
      : `${weeksPlayed} week(s) of games have been played.`}`,
    "",
    "Two rankings were produced independently. One is a rules-based model that",
    "weights strength of schedule, quality wins and bad losses. The other is",
    "yours. Below are the teams you placed at least three spots apart, with each",
    "side's one-line reasoning, followed by the underlying facts.",
    "",
    rows.map(r =>
      `${r.school}: model has them #${r.modelRank}, you have them #${r.aiRank} ` +
      `(gap ${r.gap}, ${r.favors === "ai" ? "you are higher" : "the model is higher"}).\n` +
      `  model said: ${r.modelReason || "(no reason given)"}\n` +
      `  you said:   ${r.aiReason || "(no reason given)"}`
    ).join("\n\n"),
    "",
    "FACTS:",
    factsText,
    ...(comparisonText ? ["", comparisonText] : []),
    "",
    "For each team, explain the disagreement in 2-3 sentences. Reply with a JSON",
    'array and nothing else: [{"school":"Exact Name","explanation":"..."}]',
    "",
    "Rules:",
    "- Name the specific fact the two sides are weighing differently. That is the",
    "  whole point — a gap exists because one side values something the other does not.",
    "- Cite numbers from the FACTS above, not adjectives.",
    ...(comparisonText ? [
      "- Where two of these teams have PLAYED each other, or share an opponent, that",
      "  is the strongest evidence in front of you. Use it before you reach for a",
      "  rating, and if it goes against the side you took, say so.",
    ] : []),
    "- Where the model has the better case, SAY SO plainly. Conceding a point you",
    "  cannot defend is more useful than defending all of them.",
    "- One entry per team listed, using the exact school names above.",
    "- Under 320 characters each. No markdown, no fences, no preamble.",
  ].join("\n");
}

/**
 * Ask the AI to argue its side of each disagreement. Never throws: an
 * explanation failing must not disturb either ranking, both of which are
 * already stored by the time this runs.
 */
export async function explainDisagreements(
  env: Env, season: number, week: number,
): Promise<CfpRunResult> {
  const started = Date.now();
  const db = env.DB;
  const src = "explain" as const;
  const cfg = await loadCfpConfig(db);

  const done = async (
    status: "ok" | "error" | "skipped", detail: string, ranked = 0,
  ): Promise<CfpRunResult> => {
    const ms = Date.now() - started;
    await logRun(db, season, week, src, status, cfg.aiModel, ms, detail).catch(() => {});
    return { source: src, season, week, status, ranked, ms, detail };
  };

  if (!cfg.aiEnabled) return done("skipped", "ai_enabled is 0 in cfp_config");
  if (!env.AI) return done("skipped", "no AI binding on this Worker");

  const [modelRes, aiRes] = await db.batch<any>([
    db.prepare(`SELECT school, rank, reason FROM cfp_rankings WHERE season=? AND week=? AND source='model' ORDER BY rank`).bind(season, week),
    db.prepare(`SELECT school, rank, reason FROM cfp_rankings WHERE season=? AND week=? AND source='ai' ORDER BY rank`).bind(season, week),
  ]);
  const model = (modelRes?.results || []) as any[];
  const ai = (aiRes?.results || []) as any[];
  if (!model.length || !ai.length) {
    return done("skipped", "both rankings must exist before disagreements can be explained");
  }

  const all = findDisagreements(model, ai);
  if (!all.length) {
    await db.prepare(`DELETE FROM cfp_disagreements WHERE season=? AND week=?`).bind(season, week).run();
    return done("ok", JSON.stringify({ disagreements: 0, note: "the two rankings agree closely" }));
  }
  const rows = all.slice(0, MAX_EXPLAINED);

  // Facts for exactly these teams — a focused prompt beats a big one.
  const data = await loadSeasonData(env, season, week);
  const scored = scoreTeams({ season, week, teams: data.teams, games: data.games, config: cfg });
  const power = computePowerRatings(data.teams, data.weeksPlayed);
  const digest = buildDigest(scored, data.teams, data.games, power, {
    context: data.context, recruiting: data.recruiting, market: data.market,
  });
  const wanted = new Set(rows.map(r => r.school));
  const factsText = digestToText(digest.filter(d => wanted.has(d.school)));

  // Head-to-head and common opponents, for these ~8 teams only. It belongs
  // here and not in the 60-team digest for a reason: it is O(pairs), and the
  // pairs that matter are the ones somebody is arguing about. Eight teams is
  // 28 pairs; sixty would be 1,770.
  const comparisonText = buildComparisonText(
    rows.map(r => r.school), data.games, splitGamesByTeam(data.games, power, cfg),
  );

  const basePrompt = buildExplainPrompt(season, week, data.weeksPlayed, rows, factsText, comparisonText);
  const askAi = (userPrompt: string, temperature: number) => withTimeout(
    (env.AI as any).run(cfg.aiModel, {
      messages: [
        { role: "system", content: AI_SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
      max_tokens: 1800,
      temperature,
    }),
    AI_TIMEOUT_MS,
    `Workers AI explain (${cfg.aiModel})`,
  );

  let explanations = new Map<string, string>();
  let explainRetried = false;
  let explainDiversity = { ratio: 1, repeated: [] as string[], worstPhrase: null as string | null, total: 0, distinct: 0 };
  try {
    let response = await askAi(basePrompt, 0.3);

    // The same filler failure the ranking reasons had, and for the same reason:
    // valid JSON is not the same as a useful sentence. "I overvalue SP+ and FPI"
    // three times is one thought wearing three hats. Measure, then spend one
    // more call if the answers are interchangeable.
    const asReasons = (r: any) => coerceRows(r).map((x: any) => ({ school: x.school, reason: x.explanation ?? x.reason }));
    explainDiversity = reasonDiversity(asReasons(response));
    if (explainDiversity.total >= 4 && explainDiversity.ratio < MIN_REASON_DIVERSITY) {
      explainRetried = true;
      const nudge = [
        basePrompt,
        "",
        "IMPORTANT — your previous attempt was rejected for repetition.",
        explainDiversity.worstPhrase
          ? `You wrote essentially the same sentence more than once, worst of all: "${explainDiversity.worstPhrase}".`
          : "Several of your explanations were interchangeable.",
        "Each disagreement has its OWN cause. Name the one for THIS team: which",
        "single number the two sides read differently, and which side you think is",
        "right about it. If two teams really do share a cause, say what still",
        "separates them.",
      ].join("\n");
      try {
        const second = await askAi(nudge, 0.6);
        const secondDiv = reasonDiversity(asReasons(second));
        if (secondDiv.ratio > explainDiversity.ratio) { response = second; explainDiversity = secondDiv; }
      } catch {
        // Keep the first answer. A failed retry is not worth losing the gaps over.
      }
    }

    for (const e of coerceRows(response)) {
      const school = matchSchool(String((e as any).school ?? ""), buildSchoolIndex(data.teams.map(t => t.school)));
      const text = String((e as any).explanation ?? (e as any).reason ?? "").trim();
      // Only schools that are actually IN this week's disagreement set. The AI
      // does not get to introduce a team by explaining one nobody asked about.
      if (school && wanted.has(school) && text) explanations.set(school, text.slice(0, 320));
    }
  } catch (e) {
    // Store the gaps with no explanation rather than losing them entirely.
    explanations = new Map();
  }

  const now = Math.floor(Date.now() / 1000);
  const stmts = [
    db.prepare(`DELETE FROM cfp_disagreements WHERE season=? AND week=?`).bind(season, week),
    ...all.map(r => db.prepare(
      `INSERT OR REPLACE INTO cfp_disagreements
        (season, week, school, model_rank, ai_rank, gap, favors, explanation, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).bind(season, week, r.school, r.modelRank, r.aiRank, r.gap, r.favors,
           explanations.get(r.school) ?? null, now)),
  ];
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));

  return done("ok", JSON.stringify({
    disagreements: all.length,
    explained: explanations.size,
    unexplained: all.length - explanations.size,
    reasonDiversity: Math.round(explainDiversity.ratio * 100) / 100,
    reasonRetried: explainRetried,
    repeatedReasons: explainDiversity.repeated.slice(0, 3),
    model: cfg.aiModel,
    biggest: all.slice(0, 3).map(r => `${r.school} ${r.modelRank}v${r.aiRank}`),
  }), explanations.size);
}
