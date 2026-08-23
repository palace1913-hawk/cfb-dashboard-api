/**
 * ESPN layer — free data the app was paying attention to nowhere.
 *
 * Two properties of the source shape every line of this file:
 *
 *   1. IT IS UNDOCUMENTED. site.api.espn.com is a public JSON API that ESPN
 *      never promised anybody. It can change field names, regroup arrays or
 *      disappear entirely without notice, and there is no version to pin. So
 *      NOTHING here may be allowed to throw into a caller. Every exported
 *      function wraps its own failures, records them in `espn_ingest_log` and
 *      returns a result object. Scouting, fantasy, pick'em and CFP must be
 *      unable to tell that ESPN had a bad day.
 *
 *   2. IT IS PER-TEAM. Rosters are one call per team, ~138 of them. A Worker
 *      invocation has a hard subrequest and CPU ceiling, so — exactly like
 *      src/lib/scout.ts — nothing in this file assumes it gets to finish.
 *      Each run does a BOUNDED batch, records what it completed in
 *      `espn_ingest_log`, and the next firing picks up where it stopped.
 *
 * The reason the feature exists is INJURY HISTORY. `injury_status` is the
 * current state and is disposable; `injury_events` is an append-only ledger of
 * TRANSITIONS and is the actual product. The rules it is written to, which the
 * rest of this file exists to uphold:
 *
 *   - a row is written when a player's status CHANGES, never on every poll;
 *   - `first_seen` marks when the CURRENT status began and is never reset by a
 *     run that merely observes the same status again;
 *   - a player DISAPPEARING from the feed is not a recovery, and never
 *     synthesises an 'active' event;
 *   - an ESPN status string we do not recognise is logged, not mapped to
 *     'active'. A mis-mapped status that reads as healthy is the dangerous
 *     failure here — worse than no data at all.
 *   - injury_events rows are never updated or deleted. It is a ledger.
 *
 * Team identity needs no mapping table: `teams.id` in the local D1 IS the ESPN
 * team id (verified: Alabama 333, Texas 251, Georgia 61, Ohio State 194,
 * Oregon 2483, Boise State 68). PLAYER identity does need one — ESPN athlete
 * ids are not CFBD player ids — and that is what linkEspnToScout() does, by
 * name+team, accepting only unambiguous matches.
 */

import { nowSeconds } from "./cfbd";
// Imported rather than re-implemented ON PURPOSE. cfp.ts already solved
// "what CFBD calls this school" — including the alias list, the "Ohio St" ->
// "Ohio State" expansion and the unique-prefix rule — and a second, subtly
// different copy of that logic is how two parts of the app end up disagreeing
// about whether Miami is Miami.
import { buildSchoolIndex, matchSchool, normalizeSchoolName, type SchoolIndex } from "./cfp";
import { estimateCurrentWeek } from "./week";

// ---------------------------------------------------------------------------
// Endpoints. Only these two. Both were tested by hand on 2026-08-23.
//
// NOT USED, deliberately: /injuries. Every entry it returns is dated 2020-2022
// — the endpoint is abandoned, and wiring a scouting feature to it would give
// a page full of confident, four-year-old, wrong information. The roster
// endpoint carries each athlete's live `injuries[]` and `status`, and that is
// the live source. Do not "fix" the injury feature by pointing it at /injuries.
// ---------------------------------------------------------------------------

const ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports/football/college-football";

const ROSTER_URL = (teamId: string | number) => `${ESPN_BASE}/teams/${teamId}/roster`;
const NEWS_URL = `${ESPN_BASE}/news`;

// ---------------------------------------------------------------------------
// Tunables. Conservative on purpose: too small costs one extra cron firing,
// too big costs a job that can never finish and silently never marks itself
// done.
// ---------------------------------------------------------------------------

/** The existing code writes D1 in slices of 50. Match it. */
const D1_CHUNK = 50;

/**
 * Teams whose roster we pull per run. 20 fetches, plus the writes for ~110
 * athletes each. See ESPN-NOTES.md for the subrequest arithmetic and for the
 * knob to turn if the account's per-invocation limits ever bite.
 */
const ROSTER_TEAMS_PER_RUN = 20;

/** Teams whose ESPN->scout name matching is resolved per run. No fetches. */
const LINK_TEAMS_PER_RUN = 40;

/** Ids per `WHERE athlete_id IN (...)` statement. SQLite's cap is ~999. */
const ID_BATCH = 100;

/**
 * How long a logged scope counts as done before the job redoes it.
 *
 * Rosters are 8 hours, NOT the 30 days scout.ts uses, and the difference is
 * the whole feature: scout re-reads a roster to learn that somebody's jersey
 * number changed, this re-reads it to learn that the starting quarterback is
 * out. 138 teams at 20 per run is 7 firings, so an hourly cron completes a
 * full sweep of the country roughly three times a day and an injury is seen
 * within ~8 hours of ESPN publishing it.
 */
const STALE_SEC = {
  roster: 8 * 3600,
  news: 50 * 60, // just under an hourly cron, so an hourly firing always refetches
  link: 6 * 3600,
};

/** Permanent failures a scope gets before the pipeline stops offering it. */
export const MAX_ATTEMPTS = 3;

// ---------------------------------------------------------------------------
// The status vocabulary. Fixed, small, and the ONLY thing written to
// injury_status.status / injury_events.status.
// ---------------------------------------------------------------------------

export const INJURY_STATUSES = ["out", "doubtful", "questionable", "probable", "active"] as const;
export type InjuryStatus = (typeof INJURY_STATUSES)[number];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EspnJobResult {
  job: string;
  /** true = nothing left to do for this season/scope; the cron can move on. */
  complete: boolean;
  processed: number;
  /** ESPN requests actually issued by this run. */
  espnCalls: number;
  /** Scopes skipped because espn_ingest_log already had them done. */
  skipped: number;
  errors: string[];
  detail?: string;
}

function result(job: string): EspnJobResult {
  return { job, complete: false, processed: 0, espnCalls: 0, skipped: 0, errors: [] };
}

/** One player's availability as of one observation. */
export interface InjuryObservation {
  athlete_id: string;
  player: string;
  team: string | null;
  position: string | null;
  status: InjuryStatus;
  detail: string | null;
}

/** The shape read back out of `injury_status` (the previous run's view). */
export interface InjuryStatusRow {
  athlete_id: string;
  status: string;
  detail?: string | null;
  first_seen?: number;
}

/** One row destined for the append-only `injury_events` ledger. */
export interface InjuryEventRow {
  week: number | null;
  athlete_id: string;
  player: string;
  team: string | null;
  position: string | null;
  status: InjuryStatus;
  /** NULL on first sighting. */
  prev_status: string | null;
  detail: string | null;
  source: string;
  observed_at: number;
}

export interface InjuryDiff {
  /** Transitions to APPEND. One per change, never one per poll. */
  events: InjuryEventRow[];
  /** injury_status rows needing a full write, with the first_seen to use. */
  writes: Array<{ obs: InjuryObservation; firstSeen: number; prevStatus: string | null }>;
  /** Athlete ids seen again, identical — only `last_seen` needs bumping. */
  touched: string[];
  /**
   * Known before, absent now. Recorded for visibility and NOTHING ELSE: an
   * absence is not a recovery, so these produce no event and no status write.
   */
  vanished: string[];
}

export interface EspnPlayerLite {
  athlete_id: string;
  name: string;
  team?: string | null;
  position?: string | null;
}

export interface ScoutPlayerLite {
  player_id: string;
  name: string;
  team?: string | null;
  position?: string | null;
}

export interface PlayerMatchResult {
  /** ESPN athlete_id -> CFBD scout player_id. Unambiguous matches only. */
  links: Map<string, string>;
  /** Athlete ids rejected because the name was not unique within the team. */
  ambiguous: string[];
  /** Athlete ids with no counterpart at all (defence, specialists, walk-ons). */
  unmatched: string[];
}

export interface NewsRow {
  id: string;
  published_at: number;
  headline: string;
  description: string | null;
  url: string | null;
  image_url: string | null;
  type: string | null;
  team_ids: string | null;
  athlete_ids: string | null;
}

// ===========================================================================
// PURE CORE
//
// Everything below this line to the next banner is a pure function: no fetch,
// no D1, no clock except what is passed in. This is where the rules that
// matter live, and it is what tests/espn.test.ts exercises. The I/O half of
// the file is deliberately dull by comparison.
// ===========================================================================

/**
 * A player's name reduced to what two different feeds can agree on.
 *
 * ESPN and CFBD disagree about accents ("José" / "Jose"), about punctuation
 * ("Ka'imi" / "Kaimi", "T.J." / "TJ"), about hyphens ("Smith-Jones" / "Smith
 * Jones") and about generational suffixes ("Jr.", "III"). None of those
 * differences mean two different people, and all of them will otherwise cost
 * a match.
 *
 * Returns a readable, space-separated form — "jose alvarez" — rather than a
 * squashed key, because it is easier to eyeball in a log. playerMatchKey()
 * squashes it for actual comparison, so a hyphen-vs-space disagreement cannot
 * survive into the match either way.
 *
 * SUFFIXES ARE ONLY STRIPPED FROM THE END. scout.ts's nameKey() strips them
 * anywhere with a \b word boundary, which is fine for its purposes but would
 * mangle a first name here: "Ivory Thomas" must not become "Thomas", and
 * "Vince Young" must not become "Young".
 */
const NAME_SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "v"]);

export function normalizePlayerName(raw: any): string {
  let s = String(raw ?? "")
    .toLowerCase()
    // Decompose accents and drop the combining marks: "josé" -> "jose".
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    // Punctuation becomes a space, not nothing: "smith-jones" -> "smith jones".
    // (playerMatchKey then removes the spaces, so either convention matches.)
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!s) return "";

  let parts = s.split(" ").filter(Boolean);
  // Strip trailing suffixes, repeatedly — "smith jr iii" is rare but real.
  // Never strip the last remaining token: a player whose only name normalises
  // to "v" should come back as "v", not as an empty string that matches every
  // other empty string in the league.
  while (parts.length > 1 && NAME_SUFFIXES.has(parts[parts.length - 1])) parts.pop();
  return parts.join(" ");
}

/** The comparison form: normalised and squashed, so spacing cannot matter. */
export function playerMatchKey(raw: any): string {
  return normalizePlayerName(raw).replace(/ /g, "");
}

/**
 * Resolve ESPN athletes against CFBD scout players, by name within team.
 *
 * THE CONTRACT IS THAT A MISS IS FINE AND A WRONG MATCH IS NOT. A NULL
 * scout_player_id means one scouting card has no headshot; a wrong one means
 * a card shows another human being's face next to somebody's stat line. So
 * every ambiguity is rejected rather than resolved by a tiebreak:
 *
 *   - two SCOUT players on the same team normalise to the same name -> nobody
 *     linked, because we cannot tell which card the athlete belongs to;
 *   - two ESPN athletes on the same team normalise to the same name -> nobody
 *     linked, because we cannot tell which of them is the scout player.
 *
 * Team is matched through cfp.ts's matchSchool() rather than by string
 * equality, so an ESPN team string that differs cosmetically from CFBD's
 * ("Hawai'i" / "Hawaii", "San José State") still lands on the right roster —
 * and an ESPN team that matches NOTHING in the scout roster contributes no
 * links at all rather than falling through into some global name pool.
 *
 * Position is deliberately NOT part of the key. scout_players only holds
 * skill positions, ESPN and CFBD disagree about ATH/WR and RB/FB, and adding
 * a field two feeds disagree about to a matching key loses correct matches
 * without preventing any incorrect ones.
 */
export function matchPlayers(
  espnRoster: EspnPlayerLite[],
  scoutRoster: ScoutPlayerLite[],
): PlayerMatchResult {
  const links = new Map<string, string>();
  const ambiguous: string[] = [];
  const unmatched: string[] = [];

  // --- index the scout side, nulling out anything not unique --------------
  const index: SchoolIndex = buildSchoolIndex(
    (scoutRoster || []).map(p => String(p?.team ?? "")).filter(Boolean),
  );
  // key -> player_id, or null meaning "more than one, do not use"
  const byKey = new Map<string, string | null>();
  for (const p of scoutRoster || []) {
    const team = normalizeSchoolName(p?.team);
    const name = playerMatchKey(p?.name);
    const id = String(p?.player_id ?? "");
    if (!team || !name || !id) continue;
    const k = `${team}|${name}`;
    byKey.set(k, byKey.has(k) ? null : id);
  }

  // --- count the ESPN side, so duplicates there are caught too ------------
  const espnKeyCount = new Map<string, number>();
  const keyOf = new Map<string, string>(); // athlete_id -> key
  for (const a of espnRoster || []) {
    const id = String(a?.athlete_id ?? "");
    if (!id) continue;
    const canonical = matchSchool(a?.team, index);
    const team = canonical ? normalizeSchoolName(canonical) : "";
    const name = playerMatchKey(a?.name);
    if (!team || !name) continue;
    const k = `${team}|${name}`;
    keyOf.set(id, k);
    espnKeyCount.set(k, (espnKeyCount.get(k) ?? 0) + 1);
  }

  for (const a of espnRoster || []) {
    const id = String(a?.athlete_id ?? "");
    if (!id) continue;
    const k = keyOf.get(id);
    if (!k) { unmatched.push(id); continue; }
    const hit = byKey.get(k);
    if (hit === undefined) { unmatched.push(id); continue; }
    // Ambiguous on either side. Same outcome, same reason: we do not know.
    if (hit === null || (espnKeyCount.get(k) ?? 0) > 1) { ambiguous.push(id); continue; }
    links.set(id, hit);
  }

  return { links, ambiguous, unmatched };
}

/**
 * ESPN's status string -> our five-word vocabulary. Returns NULL for anything
 * unrecognised, and null is load-bearing: the caller LOGS it and leaves the
 * player's stored status untouched rather than defaulting.
 *
 * Defaulting an unknown string to 'active' would be the single most dangerous
 * bug this file could contain — a player ESPN has newly flagged with some word
 * we have not seen would silently read as healthy on the scouting page, which
 * is worse than showing nothing. Defaulting to 'out' is no better; it would
 * bury a healthy starter. So unknown means unknown.
 *
 * MAPPING NOTES, all of them judgment calls worth arguing with:
 *   - 'day-to-day' and 'game time decision' -> questionable. Both mean "might
 *     play", which is what questionable means.
 *   - 'suspended' -> out. Not an injury, but the availability question this
 *     table answers has the same answer, and the reason is preserved in
 *     `detail`. If suspensions ever need separating, that is a vocabulary
 *     change (a 6th word) and a schema note, not a remap.
 *   - 'injured reserve' / 'inactive' -> out.
 *   - 'available' / 'healthy' -> active.
 */
const STATUS_MAP: Record<string, InjuryStatus> = {
  // out
  out: "out", o: "out",
  inactive: "out",
  injured: "out", i: "out",
  injuredreserve: "out", ir: "out",
  suspended: "out", suspension: "out",
  // doubtful
  doubtful: "doubtful", d: "doubtful",
  // questionable
  questionable: "questionable", q: "questionable",
  daytoday: "questionable", dtd: "questionable",
  gametimedecision: "questionable", gtd: "questionable",
  // probable
  probable: "probable", p: "probable",
  // active
  active: "active", a: "active",
  available: "active", healthy: "active",
};

export function normalizeInjuryStatus(raw: any): InjuryStatus | null {
  const k = String(raw ?? "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z]/g, "");
  if (!k) return null;
  return STATUS_MAP[k] ?? null;
}

/**
 * Compare the previous injury picture with the current one and produce the
 * writes. THIS FUNCTION IS THE FEATURE. Everything else is plumbing.
 *
 * Four outcomes per player, and the distinctions between them are the whole
 * point:
 *
 *   never seen before      -> one event, prev_status NULL, first_seen = now
 *   status changed         -> one event carrying the OLD status, first_seen = now
 *   same status, same info -> NO event, only `last_seen` moves
 *   same status, new info  -> NO event, detail updated, first_seen PRESERVED
 *
 * That third case is why a player out for six weeks is two rows and not six
 * hundred, and the fourth is why "out since Sept 14" does not silently become
 * "out since this morning" when ESPN edits the injury blurb.
 *
 * A player who is in `previous` and NOT in `current` is reported in
 * `vanished` and generates nothing at all. ESPN dropping a player from a
 * roster feed means ESPN dropped a player from a roster feed; it is not
 * medical clearance. Writing an 'active' event there would fabricate the exact
 * recovery date the ledger exists to record honestly.
 */
export function diffInjuries(
  previous: InjuryStatusRow[] | Map<string, InjuryStatusRow>,
  current: InjuryObservation[],
  opts: { observedAt?: number; week?: number | null; source?: string } = {},
): InjuryDiff {
  const observedAt = opts.observedAt ?? nowSeconds();
  const week = opts.week ?? null;
  const source = opts.source ?? "espn";

  const prev = previous instanceof Map
    ? previous
    : new Map((previous || []).map(p => [String(p?.athlete_id ?? ""), p]));

  const events: InjuryEventRow[] = [];
  const writes: InjuryDiff["writes"] = [];
  const touched: string[] = [];
  const seen = new Set<string>();

  for (const obs of current || []) {
    const id = String(obs?.athlete_id ?? "");
    // A row with no id or no vocabulary status is not an observation. In
    // particular this is where an unrecognised ESPN string lands: the caller
    // has already declined to build an observation for it, so the player's
    // stored status is left exactly as it was.
    if (!id || !obs?.status) continue;
    if (seen.has(id)) continue; // one observation per player per run
    seen.add(id);

    const p = prev.get(id);
    const prevStatus = p ? (String(p.status ?? "") || null) : null;

    if (!p) {
      events.push(eventOf(obs, null, week, source, observedAt));
      writes.push({ obs, firstSeen: observedAt, prevStatus: null });
    } else if (prevStatus !== obs.status) {
      events.push(eventOf(obs, prevStatus, week, source, observedAt));
      writes.push({ obs, firstSeen: observedAt, prevStatus });
    } else if (normDetail(p.detail) !== normDetail(obs.detail)) {
      // Same status, better words for it. Update the row but KEEP first_seen —
      // the injury did not restart because the blurb was edited.
      writes.push({ obs, firstSeen: Number(p.first_seen) || observedAt, prevStatus });
    } else {
      touched.push(id);
    }
  }

  const vanished: string[] = [];
  for (const id of prev.keys()) if (id && !seen.has(id)) vanished.push(id);

  return { events, writes, touched, vanished };
}

function eventOf(
  obs: InjuryObservation, prevStatus: string | null,
  week: number | null, source: string, observedAt: number,
): InjuryEventRow {
  return {
    week,
    athlete_id: String(obs.athlete_id),
    player: String(obs.player || "Unknown"),
    team: obs.team ?? null,
    position: obs.position ?? null,
    status: obs.status,
    prev_status: prevStatus,
    detail: obs.detail ?? null,
    source,
    observed_at: observedAt,
  };
}

function normDetail(v: any): string {
  return String(v ?? "").trim().toLowerCase();
}

/**
 * Pull the athlete objects out of a roster payload.
 *
 * ESPN GROUPS THEM. The response is
 *   { athletes: [ {position:"offense", items:[...]}, {position:"defense", ...} ] }
 * not a flat array — reading `payload.athletes` as a list of players yields
 * three "players" named undefined. Both shapes are accepted anyway, plus the
 * object-with-items form, because the cost of tolerating a shape ESPN might
 * switch to is four lines and the cost of not tolerating it is an outage.
 */
export function extractRosterAthletes(payload: any): any[] {
  const root = payload?.athletes;
  const groups = Array.isArray(root) ? root : root ? [root] : [];
  const out: any[] = [];
  for (const g of groups) {
    if (Array.isArray(g?.items)) { out.push(...g.items); continue; }
    if (Array.isArray(g?.athletes)) { out.push(...g.athletes); continue; }
    // Flat fallback: it looks like a person rather than a grouping.
    if (g && (g.id != null || g.fullName || g.displayName)) out.push(g);
  }
  return out;
}

/**
 * The status ESPN is asserting for one athlete, plus the words explaining it.
 *
 * PRECEDENCE — `injuries[]` first, `status` second, and the order matters:
 * `status` is a roster-membership field ("Active" as in "on the team"), while
 * an `injuries[]` entry is a specific availability claim. A player can be, and
 * routinely is, `status.name === "Active"` while carrying an injury entry that
 * says Out. Reading `status` first would erase every injury on the feed.
 *
 * Returns `{ status: null, raw }` when the string is unrecognised, so the
 * caller can log the raw value instead of guessing.
 */
export function readAthleteStatus(athlete: any): {
  status: InjuryStatus | null; detail: string | null; raw: string;
} {
  const injuries = Array.isArray(athlete?.injuries) ? athlete.injuries : [];
  // Most recent first where ESPN gives a date; entries without one keep their
  // feed order behind those with one.
  const sorted = [...injuries].sort((a, b) => dateMs(b?.date) - dateMs(a?.date));
  const inj = sorted.find(i => i && (i.status || i.type || i.details));

  if (inj) {
    const raw = String(
      inj?.status ?? inj?.type?.name ?? inj?.type?.description ?? inj?.type ?? "",
    );
    return { status: normalizeInjuryStatus(raw), detail: injuryDetail(inj), raw };
  }

  const s = athlete?.status;
  const raw = typeof s === "string"
    ? s
    : String(
        s?.name ?? (typeof s?.type === "string" ? s.type : s?.type?.name) ?? s?.abbreviation ?? "",
      );
  // Note the deliberate absence of a `?? s` fallback: stringifying a status
  // OBJECT whose fields we did not recognise would produce "[object Object]",
  // which is not a status ESPN ever sent and would fill the unknown-status log
  // with noise instead of the actual word that changed.
  return { status: normalizeInjuryStatus(raw), detail: null, raw };
}

function dateMs(v: any): number {
  const t = Date.parse(String(v ?? ""));
  return Number.isFinite(t) ? t : 0;
}

/** "Knee (left), out for season — returns 2026-11-01", best effort. */
function injuryDetail(inj: any): string | null {
  const d = inj?.details ?? {};
  const bits = [
    d?.type, d?.location, d?.side, d?.detail,
    inj?.shortComment, inj?.longComment,
  ]
    .map(v => (v == null ? "" : String(v).trim()))
    .filter(Boolean);
  const ret = d?.returnDate ? `returns ${String(d.returnDate).slice(0, 10)}` : "";
  if (ret) bits.push(ret);
  // De-duplicate: ESPN often repeats the type inside the comment.
  const seen = new Set<string>();
  const kept = bits.filter(b => {
    const k = b.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const s = kept.join(" — ").slice(0, 400);
  return s || null;
}

/**
 * Articles -> news_items rows.
 *
 * `categories` is the interesting part: it is where an article's team and
 * athlete associations live, as objects carrying either `teamId`/`team.id` or
 * `athleteId`/`athlete.id`. Both spellings are read because ESPN uses both
 * depending on the article, and an association we fail to parse is a scouting
 * card that never learns why its player's usage moved.
 *
 * IDs are stored comma-separated rather than in a join table because the whole
 * consumer is "show me news for this team", which is a LIKE against a handful
 * of rows. A join table would be more correct and would buy nothing.
 */
export function parseNewsArticles(payload: any): NewsRow[] {
  const articles = Array.isArray(payload?.articles) ? payload.articles
    : Array.isArray(payload) ? payload : [];
  const out: NewsRow[] = [];
  const seen = new Set<string>();

  for (const a of articles) {
    const id = newsId(a);
    if (!id || seen.has(id)) continue;

    const headline = String(a?.headline ?? a?.title ?? "").trim();
    if (!headline) continue; // a news row with no headline has nothing to show

    const teamIds: string[] = [];
    const athleteIds: string[] = [];
    for (const c of Array.isArray(a?.categories) ? a.categories : []) {
      const t = c?.teamId ?? c?.team?.id ?? (c?.type === "team" ? c?.id : null);
      const p = c?.athleteId ?? c?.athlete?.id ?? (c?.type === "athlete" ? c?.id : null);
      if (t != null && String(t) && !teamIds.includes(String(t))) teamIds.push(String(t));
      if (p != null && String(p) && !athleteIds.includes(String(p))) athleteIds.push(String(p));
    }

    const published = dateMs(a?.published ?? a?.lastModified);

    seen.add(id);
    out.push({
      id,
      // A missing/unparseable date becomes 0 rather than NaN — published_at is
      // NOT NULL and the index sorts on it, so NaN would poison the ordering.
      published_at: published ? Math.floor(published / 1000) : 0,
      headline,
      description: str(a?.description),
      url: str(a?.links?.web?.href ?? a?.links?.mobile?.href),
      image_url: str(firstImage(a)),
      type: str(a?.type),
      team_ids: teamIds.length ? teamIds.join(",") : null,
      athlete_ids: athleteIds.length ? athleteIds.join(",") : null,
    });
  }
  return out;
}

/**
 * A stable primary key for an article.
 *
 * `id` when ESPN sends one; otherwise the numeric id embedded in the API link
 * (…/news/12345); otherwise the source identifier; otherwise the web URL.
 * The one thing that must never happen is a key that changes between polls —
 * that would re-insert the same article under a new id every hour.
 */
function newsId(a: any): string {
  if (a?.id != null && String(a.id)) return String(a.id);
  const apiHref = String(a?.links?.api?.news?.href ?? a?.links?.api?.self?.href ?? "");
  const m = apiHref.match(/\/(\d+)(?:\?|$)/);
  if (m) return m[1];
  if (a?.dataSourceIdentifier) return String(a.dataSourceIdentifier);
  const web = String(a?.links?.web?.href ?? "");
  return web || "";
}

function firstImage(a: any): string | null {
  const imgs = Array.isArray(a?.images) ? a.images : [];
  for (const i of imgs) {
    const u = i?.url ?? i?.href;
    if (u) return String(u);
  }
  return null;
}

function str(v: any): string | null {
  const s = v == null ? "" : String(v).trim();
  return s || null;
}

// ===========================================================================
// I/O — fetching, logging, writing. Nothing below here may throw at a caller.
// ===========================================================================

interface FetchOutcome {
  data: any;
  ok: boolean;
  /** HTTP status, or null for a network/parse failure. */
  status: number | null;
  retryable: boolean;
}

/**
 * One ESPN call, wrapped. Never throws.
 *
 * Triage matches scout.ts's, for the same reason: "this URL will never work"
 * and "ESPN is having a bad minute" need different handling, or one dead team
 * consumes a slot in every future batch forever.
 *
 *   404      -> ESPN has no roster at this id. Not retryable.
 *   429, 5xx -> rate limit or ESPN-side fault. Retryable, and it must not
 *               count against the scope's attempt budget.
 *   other 4xx-> our URL is wrong. Not retryable; retrying repeats the mistake.
 *   no status-> network or JSON parse failure. Retryable.
 */
/**
 * How this client identifies itself to ESPN. Contactable and truthful: a
 * hobby college-football dashboard, reading public roster JSON a few times a
 * week. If that is unwelcome, it should be easy for them to say so.
 */
const ESPN_USER_AGENT =
  "cfb-dashboard/1.0 (+https://cfb.perpetual8.app; personal college football dashboard)";

async function espnFetch(url: string, r: EspnJobResult, tag: string): Promise<FetchOutcome> {
  r.espnCalls++;
  try {
    // A Worker's fetch() sends no User-Agent, and a great many APIs reject an
    // unidentified client outright — which is exactly the 403 this hit on the
    // first live run. This UA is honest: it says what the client is and where
    // to find it, which is what a well-behaved automated consumer should do.
    //
    // Deliberately NOT a spoofed browser string. If ESPN refuses a properly
    // identified client, that is a considered block and the answer is to stop
    // asking, not to dress up as Chrome.
    const res = await fetch(url, {
      headers: {
        Accept: "application/json, text/plain, */*",
        "User-Agent": ESPN_USER_AGENT,
      },
    });
    if (!res.ok) {
      const status = res.status;
      const retryable = status === 429 || status >= 500;
      const msg = `${tag}: ESPN ${status} for ${url}`;
      console.error(`[espn] ${msg}${retryable ? " (retryable)" : " (permanent)"}`);
      r.errors.push(msg);
      return { data: null, ok: false, status, retryable };
    }
    const data = await res.json();
    return { data, ok: true, status: 200, retryable: false };
  } catch (e) {
    // Includes JSON.parse failures, which is exactly what a shape change to
    // an HTML error page looks like from here.
    const msg = `${tag}: ${String((e as any)?.message || e)}`;
    console.error(`[espn] ${msg} (retryable)`);
    r.errors.push(msg);
    return { data: null, ok: false, status: null, retryable: true };
  }
}

// --- espn_ingest_log — the resumability spine ------------------------------
// Same pattern as scout_ingest_log, with one deliberate difference: NOTHING
// here rethrows. scout.ts's doneScopes() throws when the table is missing, on
// the reasoning that a backfill with no bookkeeping is worse than no backfill.
// This layer's rule is stronger — it may never break the app — so a missing
// table means "do nothing this run and say so".

async function doneScopes(
  db: D1Database, season: number, job: string, maxAgeSec: number,
): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const { results } = await db
      .prepare(`SELECT scope, done_at FROM espn_ingest_log WHERE season = ? AND job = ? AND status = 'ok'`)
      .bind(season, job).all<{ scope: string; done_at: number }>();
    const cutoff = maxAgeSec > 0 ? nowSeconds() - maxAgeSec : -1;
    for (const row of results || []) {
      if (cutoff < 0 || Number(row.done_at) >= cutoff) out.add(String(row.scope));
    }
  } catch (e) {
    console.error(`[espn] espn_ingest_log unreadable (has espn-schema.sql been applied?):`, e);
    throw e; // caught by the exported function's own wrapper, never by a caller
  }
  return out;
}

async function markScope(
  db: D1Database, season: number, job: string, scope: string,
  status: "ok" | "partial" | "error" | "info", detail?: string,
): Promise<void> {
  try {
    await db.prepare(
      `INSERT INTO espn_ingest_log (season, job, scope, done_at, status, detail)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(season, job, scope) DO UPDATE SET
         done_at = excluded.done_at, status = excluded.status, detail = excluded.detail`
    ).bind(season, job, scope, nowSeconds(), status, detail ?? null).run();
  } catch (e) {
    console.error(`[espn] failed to log ${job}/${scope}:`, e);
  }
}

async function readLog(
  db: D1Database, season: number, job: string, scope: string,
): Promise<{ status: string; cursor: string | null; attempts: number }> {
  try {
    const row = await db
      .prepare(`SELECT status, detail FROM espn_ingest_log WHERE season = ? AND job = ? AND scope = ?`)
      .bind(season, job, scope).first<{ status: string; detail: string | null }>();
    if (!row) return { status: "none", cursor: null, attempts: 0 };
    let cursor: string | null = null, attempts = 0;
    try {
      const d = row.detail ? JSON.parse(row.detail) : null;
      if (d && typeof d === "object") {
        cursor = d.cursor != null ? String(d.cursor) : null;
        attempts = Number(d.attempts) || 0;
      }
    } catch { /* free-text detail from an older run — start over */ }
    return { status: String(row.status || ""), cursor, attempts };
  } catch {
    return { status: "none", cursor: null, attempts: 0 };
  }
}

/** Record a failed fetch. A retryable failure does NOT spend an attempt. */
async function recordFailure(
  db: D1Database, season: number, job: string, scope: string, out: FetchOutcome, note: string,
): Promise<number> {
  const prior = (await readLog(db, season, job, scope)).attempts;
  const attempts = out.retryable ? prior : prior + 1;
  await markScope(db, season, job, scope, "error", JSON.stringify({
    attempts, status: out.status, retryable: out.retryable, note,
  }));
  if (!out.retryable && attempts >= MAX_ATTEMPTS) {
    console.error(`[espn] ${job}/${scope}: abandoned after ${attempts} permanent failures (${note})`);
  }
  return attempts;
}

/** Scopes that have failed permanently MAX_ATTEMPTS times. Stop offering them. */
async function abandonedScopes(
  db: D1Database, season: number, job: string,
): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const { results } = await db
      .prepare(`SELECT scope, detail FROM espn_ingest_log WHERE season = ? AND job = ? AND status = 'error'`)
      .bind(season, job).all<{ scope: string; detail: string | null }>();
    for (const row of results || []) {
      try {
        const d = JSON.parse(row.detail || "{}");
        if (d?.retryable === false && (Number(d?.attempts) || 0) >= MAX_ATTEMPTS) out.add(String(row.scope));
      } catch { /* older free-text detail — treat as retryable */ }
    }
  } catch (e) {
    console.error(`[espn] could not read abandoned scopes for ${job}:`, e);
  }
  return out;
}

/**
 * Chunked D1 writes, 50 at a time. A failed chunk is logged and stepped over,
 * but COUNTED — a scope with failures must not be marked done, or those rows
 * are never retried.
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
      console.error(`[espn] ${tag}: batch rows ${i}-${i + slice.length} failed:`, e);
    }
  }
  return { written, failed };
}

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// ===========================================================================
// 1. ROSTERS  (+ the injury pipeline that hangs off them)
// ===========================================================================

/**
 * Every FBS team's ESPN roster, in bounded resumable batches.
 *
 * TEAM LIST — local `teams` table, `classification = 'fbs'`, zero ESPN calls.
 * This is only possible because `teams.id` IS the ESPN team id; if that ever
 * stops being true the symptom is 138 consecutive 404s, all logged, and an
 * espn_players table that stays empty. It cannot corrupt anything.
 *
 * Per run: ROSTER_TEAMS_PER_RUN teams, each one fetch plus its writes. A team
 * that 404s or comes back empty is logged and stepped over; after MAX_ATTEMPTS
 * permanent failures it stops being offered so it cannot occupy a slot in
 * every future batch.
 *
 * Each team's roster drives three things in one pass:
 *   espn_players   — id, name, position, jersey, headshot (the point of it)
 *   injury_status  — current availability, overwritten
 *   injury_events  — transitions only, appended, never touched again
 */
export async function refreshEspnRosters(env: Env, season: number): Promise<EspnJobResult> {
  const r = result("roster");
  try {
    const db = env.DB;

    const teams = await fbsTeams(db);
    if (!teams.length) {
      r.errors.push("no FBS rows in `teams` — has the teams cron run?");
      r.detail = "no team list";
      console.warn(`[espn] roster: ${r.detail}`);
      return r;
    }

    const done = await doneScopes(db, season, "roster", STALE_SEC.roster);
    const dead = await abandonedScopes(db, season, "roster");
    const pending = teams.filter(t => !done.has(String(t.id)) && !dead.has(String(t.id)));
    r.skipped = teams.length - pending.length;

    if (!pending.length) {
      r.complete = true;
      r.detail = `all ${teams.length} rosters current`;
      return r;
    }

    // Best-effort week stamp for the ledger. injury_events.week is nullable
    // and purely for reading the season back as a story; an estimate that is
    // a day out at a week boundary is fine, a crash is not.
    let week: number | null = null;
    try { week = estimateCurrentWeek(season); } catch { week = null; }

    const batch = pending.slice(0, ROSTER_TEAMS_PER_RUN);
    const unknownStatuses = new Map<string, { count: number; sample: string }>();

    for (const t of batch) {
      const scope = String(t.id);
      const out = await espnFetch(ROSTER_URL(t.id), r, `roster:${t.school}`);
      if (!out.ok) {
        await recordFailure(db, season, "roster", scope, out, "roster fetch failed");
        continue;
      }

      const athletes = extractRosterAthletes(out.data);
      if (!athletes.length) {
        // A 200 with nobody in it. Either ESPN has not loaded this team yet or
        // the payload shape moved under us. Either way do NOT mark it done —
        // and do not spend an attempt, because both causes are transient until
        // proven otherwise.
        await markScope(db, season, "roster", scope, "error",
          JSON.stringify({ attempts: 0, retryable: true, note: "no athletes in payload" }));
        console.warn(`[espn] roster:${t.school}: 200 but no athletes parsed`);
        continue;
      }

      const ts = nowSeconds();
      const playerStmts: D1PreparedStatement[] = [];
      const observations: InjuryObservation[] = [];

      for (const a of athletes) {
        const id = String(a?.id ?? "");
        if (!id) continue;
        const name = String(a?.fullName ?? a?.displayName ?? "").trim();
        if (!name) continue;
        const position = str(a?.position?.abbreviation ?? a?.position?.name);
        const jersey = a?.jersey != null ? String(a.jersey) : null;

        playerStmts.push(db.prepare(
          `INSERT INTO espn_players
             (season, athlete_id, name, team_id, team, position, jersey, headshot_url, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(season, athlete_id) DO UPDATE SET
             name=excluded.name, team_id=excluded.team_id, team=excluded.team,
             position=excluded.position, jersey=excluded.jersey,
             headshot_url=excluded.headshot_url, updated_at=excluded.updated_at`
          // scout_player_id is deliberately NOT in the update list:
          // linkEspnToScout owns that column and a roster refresh must not
          // blank out a link it has no opinion about.
        ).bind(
          season, id, name, t.id, t.school, position, jersey,
          str(a?.headshot?.href), ts,
        ));

        const st = readAthleteStatus(a);
        if (st.status === null) {
          // UNKNOWN. Do not guess, do not default, do not touch this player's
          // stored status. Collect it and log it once at the end of the run.
          const key = st.raw.trim() || "(empty)";
          const cur = unknownStatuses.get(key);
          if (cur) cur.count++;
          else unknownStatuses.set(key, { count: 1, sample: `${name} (${t.school})` });
          continue;
        }
        observations.push({
          athlete_id: id, player: name, team: t.school,
          position, status: st.status, detail: st.detail,
        });
      }

      const players = await writeChunked(db, playerStmts, `roster:${t.school}`);
      r.processed += players.written;

      const inj = await applyInjuries(db, season, week, observations, r, t.school);

      const failed = players.failed + inj.failed;
      await markScope(
        db, season, "roster", scope, failed ? "error" : "ok",
        JSON.stringify({
          attempts: 0, retryable: true, team: t.school,
          players: players.written, events: inj.events, changed: inj.changed, failed,
        }),
      );
    }

    await logUnknownStatuses(db, season, unknownStatuses, r);

    const left = pending.length - batch.length;
    r.complete = left === 0;
    r.detail = `rosters: ${batch.length} teams this run, ${left} pending, ${r.processed} players`;
    console.log(`[espn] ${r.detail}`);
    return r;
  } catch (e) {
    // The outer net. Anything at all that got past the inner handling — an
    // unreadable espn_ingest_log, a D1 outage, a shape we did not imagine —
    // stops here and becomes a logged result rather than a thrown error.
    const msg = `roster job failed: ${String((e as any)?.message || e)}`;
    console.error(`[espn] ${msg}`);
    r.errors.push(msg);
    r.detail = "aborted";
    return r;
  }
}

/** The FBS team list, from local D1. `teams.id` is the ESPN team id. */
async function fbsTeams(db: D1Database): Promise<Array<{ id: number; school: string }>> {
  const { results } = await db
    .prepare(`SELECT id, school FROM teams WHERE classification = 'fbs' AND id IS NOT NULL ORDER BY school`)
    .all<{ id: number; school: string }>();
  return (results || [])
    .map(t => ({ id: Number(t.id), school: String(t.school || "").trim() }))
    .filter(t => Number.isFinite(t.id) && t.school);
}

/**
 * Turn one team's observations into ledger rows and status rows.
 *
 * WRITE ORDER — events first, then statuses. If the invocation dies between
 * the two, the ledger has a transition whose current-state row was not
 * updated, so the next run sees the old status and writes the SAME transition
 * again: a duplicate row in an append-only table, visible and harmless. The
 * other order loses a transition permanently, and a transition that was never
 * recorded is one nobody can ever recover. Prefer a duplicate to a hole.
 *
 * The previous picture is read by athlete id, not by team, so a mid-season
 * transfer is one player with continuous history rather than a new sighting.
 */
async function applyInjuries(
  db: D1Database, season: number, week: number | null,
  observations: InjuryObservation[], r: EspnJobResult, tag: string,
): Promise<{ events: number; changed: number; failed: number }> {
  if (!observations.length) return { events: 0, changed: 0, failed: 0 };

  const ids = observations.map(o => o.athlete_id);
  const previous: InjuryStatusRow[] = [];
  try {
    for (const ids100 of chunk(ids, ID_BATCH)) {
      const holes = ids100.map(() => "?").join(",");
      const { results } = await db.prepare(
        `SELECT athlete_id, status, detail, first_seen FROM injury_status
          WHERE season = ? AND athlete_id IN (${holes})`
      ).bind(season, ...ids100).all<InjuryStatusRow>();
      for (const row of results || []) previous.push(row);
    }
  } catch (e) {
    // Without the previous picture we cannot tell a transition from a poll,
    // and writing events blind would spam the ledger with duplicates. Skip the
    // injury half of this team entirely; espn_players is already written and
    // the next run will pick the team up again.
    const msg = `${tag}: injury_status unreadable, skipping injury diff: ${String((e as any)?.message || e)}`;
    console.error(`[espn] ${msg}`);
    r.errors.push(msg);
    return { events: 0, changed: 0, failed: 1 };
  }

  const observedAt = nowSeconds();
  const diff = diffInjuries(previous, observations, { observedAt, week, source: "espn" });

  const stmts: D1PreparedStatement[] = [];

  // 1. the ledger — append only, never an UPDATE, never a DELETE
  for (const e of diff.events) {
    stmts.push(db.prepare(
      `INSERT INTO injury_events
         (season, week, athlete_id, player, team, position, status, prev_status, detail, source, observed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      season, e.week, e.athlete_id, e.player, e.team, e.position,
      e.status, e.prev_status, e.detail, e.source, e.observed_at,
    ));
  }

  // 2. current state — first_seen comes from the diff, which preserves it
  //    whenever the status itself did not change
  for (const w of diff.writes) {
    stmts.push(db.prepare(
      `INSERT INTO injury_status
         (season, athlete_id, player, team, position, status, detail, source, first_seen, last_seen, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(season, athlete_id) DO UPDATE SET
         player=excluded.player, team=excluded.team, position=excluded.position,
         status=excluded.status, detail=excluded.detail, source=excluded.source,
         first_seen=excluded.first_seen, last_seen=excluded.last_seen,
         updated_at=excluded.updated_at`
    ).bind(
      season, w.obs.athlete_id, w.obs.player, w.obs.team, w.obs.position,
      w.obs.status, w.obs.detail, "espn", w.firstSeen, observedAt, observedAt,
    ));
  }

  // 3. everybody unchanged: bump last_seen ONLY, 100 players per statement.
  //    A per-player upsert here would be ~110 statements per team for a column
  //    nobody reads except to answer "is this row stale" — this is 2.
  for (const ids100 of chunk(diff.touched, ID_BATCH)) {
    const holes = ids100.map(() => "?").join(",");
    stmts.push(db.prepare(
      `UPDATE injury_status SET last_seen = ?, updated_at = ?
        WHERE season = ? AND athlete_id IN (${holes})`
    ).bind(observedAt, observedAt, season, ...ids100));
  }

  const { failed } = await writeChunked(db, stmts, `injury:${tag}`);
  if (diff.events.length) {
    console.log(`[espn] injury:${tag}: ${diff.events.length} transition(s), ${diff.writes.length} status writes`);
  }
  // `diff.vanished` is empty here BY CONSTRUCTION — the SELECT above only asks
  // about athletes who are in this payload, so a player who dropped out of the
  // feed is never even loaded. That is the strongest possible form of "an
  // absence is not a recovery": there is no code path that could write one.
  // The field exists on the diff for callers that do supply a fuller previous
  // picture, and for the test that pins the rule down.
  return { events: diff.events.length, changed: diff.writes.length, failed };
}

/**
 * Write unrecognised status strings to espn_ingest_log, one scope per distinct
 * string, so they are discoverable with a single query:
 *
 *   SELECT scope, detail FROM espn_ingest_log
 *    WHERE job = 'roster' AND scope LIKE '__unknown_status%';
 *
 * These scopes are never team ids, so they can never enter the roster batch;
 * they are marked retryable so they can never be counted as abandoned either.
 * They exist to be read by a human who then adds the word to STATUS_MAP.
 */
async function logUnknownStatuses(
  db: D1Database, season: number,
  unknown: Map<string, { count: number; sample: string }>,
  r: EspnJobResult,
): Promise<void> {
  if (!unknown.size) return;
  for (const [raw, info] of unknown) {
    const msg = `unrecognised ESPN status "${raw}" on ${info.count} athlete(s), e.g. ${info.sample}`;
    console.error(`[espn] ${msg} — NOT mapped; those players' stored status is unchanged`);
    r.errors.push(msg);
    await markScope(
      db, season, "roster", `__unknown_status:${raw.slice(0, 60)}`, "error",
      JSON.stringify({ attempts: 0, retryable: true, raw, count: info.count, sample: info.sample }),
    );
  }
}

// ===========================================================================
// 2. NEWS
// ===========================================================================

/**
 * The national college football news feed. ONE call, no batching needed —
 * ESPN returns ~10 articles and the whole job is a single fetch plus one or
 * two D1 batches.
 *
 * Bounded by staleness rather than by scope count: a firing inside
 * STALE_SEC.news of the last successful one returns immediately without
 * touching the network.
 *
 * `news_items` has no season column (an article is an article), so `season` is
 * used only for the ingest-log key.
 */
export async function refreshEspnNews(env: Env, season: number): Promise<EspnJobResult> {
  const r = result("news");
  try {
    const db = env.DB;
    const scope = "latest";

    const done = await doneScopes(db, season, "news", STALE_SEC.news);
    if (done.has(scope)) {
      r.complete = true; r.skipped = 1;
      r.detail = "news fetched recently";
      return r;
    }

    const out = await espnFetch(NEWS_URL, r, "news");
    if (!out.ok) {
      await recordFailure(db, season, "news", scope, out, "news fetch failed");
      r.detail = `news fetch failed (${out.retryable ? "retryable" : "permanent"})`;
      return r;
    }

    const rows = parseNewsArticles(out.data);
    if (!rows.length) {
      // Do not mark done: an empty feed is either a quiet hour or a shape
      // change, and neither is worth a stale 'ok' that suppresses retries.
      await markScope(db, season, "news", scope, "error",
        JSON.stringify({ attempts: 0, retryable: true, note: "no articles parsed" }));
      r.detail = "no articles parsed";
      console.warn(`[espn] news: ${r.detail}`);
      return r;
    }

    const ts = nowSeconds();
    const stmts = rows.map(n => db.prepare(
      `INSERT INTO news_items
         (id, published_at, headline, description, url, image_url, type, team_ids, athlete_ids, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         published_at=excluded.published_at, headline=excluded.headline,
         description=excluded.description, url=excluded.url, image_url=excluded.image_url,
         type=excluded.type, team_ids=excluded.team_ids, athlete_ids=excluded.athlete_ids,
         updated_at=excluded.updated_at`
    ).bind(
      n.id, n.published_at, n.headline, n.description, n.url, n.image_url,
      n.type, n.team_ids, n.athlete_ids, ts,
    ));

    const { written, failed } = await writeChunked(db, stmts, "news");
    r.processed = written;
    r.complete = failed === 0;
    await markScope(
      db, season, "news", scope, failed ? "error" : "ok",
      JSON.stringify({ attempts: 0, retryable: true, articles: written, failed }),
    );
    r.detail = `news: ${written} articles${failed ? `, ${failed} failed` : ""}`;
    console.log(`[espn] ${r.detail}`);
    return r;
  } catch (e) {
    const msg = `news job failed: ${String((e as any)?.message || e)}`;
    console.error(`[espn] ${msg}`);
    r.errors.push(msg);
    r.detail = "aborted";
    return r;
  }
}

// ===========================================================================
// 3. LINKING ESPN ATHLETES TO SCOUT PLAYERS
// ===========================================================================

/**
 * Resolve espn_players.scout_player_id by name+team.
 *
 * Zero network calls — both sides are already in D1 — so the only budget this
 * spends is CPU and D1 writes. Bounded and resumable by TEAM rather than by
 * row, which is not an arbitrary choice: ambiguity is defined WITHIN a team,
 * so a batch that could split a team across two runs could see one "Chris
 * Johnson" this run and the other next run and confidently link both.
 *
 * Only rows whose computed link DIFFERS from what is stored are written, so a
 * steady-state pass over 15,000 athletes issues almost no writes at all. A
 * link that becomes ambiguous later (a transfer arrives with the same name) is
 * actively set back to NULL — a stale wrong link is exactly the failure this
 * whole function is arranged to avoid.
 */
export async function linkEspnToScout(env: Env, season: number): Promise<EspnJobResult> {
  const r = result("link");
  try {
    const db = env.DB;
    const scope = "all";

    const done = await doneScopes(db, season, "link", STALE_SEC.link);
    if (done.has(scope)) {
      r.complete = true; r.skipped = 1;
      r.detail = "links current";
      return r;
    }

    const { results: scoutRows } = await db
      .prepare(`SELECT player_id, name, team, position FROM scout_players WHERE season = ?`)
      .bind(season).all<ScoutPlayerLite>();
    const scoutRoster = (scoutRows || []) as ScoutPlayerLite[];
    if (!scoutRoster.length) {
      // Not an error: scouting simply has not ingested this season yet. Do not
      // mark the scope done, so the next firing tries again.
      r.detail = "scout_players is empty — nothing to link against";
      console.warn(`[espn] link: ${r.detail}`);
      return r;
    }

    const { results: teamRows } = await db
      .prepare(`SELECT DISTINCT team FROM espn_players WHERE season = ? AND team IS NOT NULL ORDER BY team`)
      .bind(season).all<{ team: string }>();
    const teams = (teamRows || []).map(t => String(t.team)).filter(Boolean);
    if (!teams.length) {
      r.detail = "espn_players is empty — run refreshEspnRosters first";
      console.warn(`[espn] link: ${r.detail}`);
      return r;
    }

    const prev = await readLog(db, season, "link", scope);
    const start = prev.cursor ? teams.findIndex(t => t > prev.cursor!) : 0;
    const from = start < 0 ? teams.length : start;
    const slice = teams.slice(from, from + LINK_TEAMS_PER_RUN);
    if (!slice.length) {
      r.complete = true;
      await markScope(db, season, "link", scope, "ok", JSON.stringify({ cursor: null, teams: teams.length }));
      r.detail = "links current";
      return r;
    }

    const holes = slice.map(() => "?").join(",");
    const { results: espnRows } = await db.prepare(
      `SELECT athlete_id, name, team, position, scout_player_id
         FROM espn_players WHERE season = ? AND team IN (${holes})`
    ).bind(season, ...slice).all<EspnPlayerLite & { scout_player_id: string | null }>();
    const espnRoster = (espnRows || []) as Array<EspnPlayerLite & { scout_player_id: string | null }>;

    const m = matchPlayers(espnRoster, scoutRoster);

    const ts = nowSeconds();
    const stmts: D1PreparedStatement[] = [];
    let cleared = 0;
    for (const a of espnRoster) {
      const want = m.links.get(String(a.athlete_id)) ?? null;
      const have = a.scout_player_id ?? null;
      if (want === have) continue; // the overwhelmingly common case: no write
      if (want === null) cleared++;
      stmts.push(db.prepare(
        `UPDATE espn_players SET scout_player_id = ?, updated_at = ?
          WHERE season = ? AND athlete_id = ?`
      ).bind(want, ts, season, String(a.athlete_id)));
    }

    const { written, failed } = await writeChunked(db, stmts, "link");
    r.processed = written;

    const last = slice[slice.length - 1];
    const finished = from + slice.length >= teams.length && failed === 0;
    r.complete = finished;
    await markScope(
      db, season, "link", scope, finished ? "ok" : "partial",
      JSON.stringify({
        cursor: finished ? null : last,
        teams: teams.length, done: from + slice.length,
        linked: m.links.size, ambiguous: m.ambiguous.length, cleared, failed,
      }),
    );

    r.detail =
      `link: ${slice.length} teams (${from + slice.length}/${teams.length}), ` +
      `${m.links.size} matched, ${m.ambiguous.length} ambiguous (left NULL), ` +
      `${written} rows changed${cleared ? `, ${cleared} cleared` : ""}`;
    console.log(`[espn] ${r.detail}${finished ? " (complete)" : " (resuming next run)"}`);
    return r;
  } catch (e) {
    const msg = `link job failed: ${String((e as any)?.message || e)}`;
    console.error(`[espn] ${msg}`);
    r.errors.push(msg);
    r.detail = "aborted";
    return r;
  }
}

// ===========================================================================
// Status helper — for the cron driver and an admin route
// ===========================================================================

/**
 * What the ESPN layer has and has not got. Never throws: this is exactly the
 * kind of function that gets called from a debug route while the table it
 * reads does not exist yet.
 */
export async function espnIngestStatus(env: Env, season: number) {
  const out: any = {
    season, players: 0, linked: 0, injured: 0, events: 0, news: 0, log: [], error: null,
  };
  try {
    const db = env.DB;
    const p = await db.prepare(
      `SELECT COUNT(*) c, SUM(CASE WHEN scout_player_id IS NOT NULL THEN 1 ELSE 0 END) linked
         FROM espn_players WHERE season = ?`
    ).bind(season).first<{ c: number; linked: number }>();
    out.players = p?.c ?? 0;
    out.linked = p?.linked ?? 0;

    const i = await db.prepare(
      `SELECT COUNT(*) c FROM injury_status WHERE season = ? AND status <> 'active'`
    ).bind(season).first<{ c: number }>();
    out.injured = i?.c ?? 0;

    const e = await db.prepare(`SELECT COUNT(*) c FROM injury_events WHERE season = ?`)
      .bind(season).first<{ c: number }>();
    out.events = e?.c ?? 0;

    const n = await db.prepare(`SELECT COUNT(*) c FROM news_items`).first<{ c: number }>();
    out.news = n?.c ?? 0;

    const { results } = await db.prepare(
      `SELECT job, status, COUNT(*) n, MAX(done_at) last
         FROM espn_ingest_log WHERE season = ? GROUP BY job, status ORDER BY job, status`
    ).bind(season).all<any>();
    out.log = results || [];
  } catch (e) {
    out.error = String((e as any)?.message || e);
    console.error(`[espn] status read failed:`, e);
  }
  return out;
}
