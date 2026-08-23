// Health reporting.
//
// cache_meta has been faithfully recording status='error' on every failed
// refresh since the app was built, and nothing has ever read it. Three CFBD
// endpoints were dead for months without anyone noticing, because a cron that
// fails silently looks exactly like a cron that succeeds.
//
// This turns that table into an answer to one question: is anything broken
// right now? The classification is a pure function so it can be tested without
// a database, and the route below is a thin wrapper around it.

/** How far past its own TTL a resource may drift before it is called stale. */
export const STALE_GRACE = 1.5;

/**
 * Resources that must be fresh for the app to be doing its job, with how long
 * each is allowed to go without a successful refresh. These are the ones worth
 * waking up for; everything else is reported but never escalates past
 * "degraded".
 */
export const CRITICAL: Record<string, number> = {
  "rankings:%": 36 * 3600,
  "records:%": 36 * 3600,
  "ratings:sp:%": 36 * 3600,
  "betting:%": 12 * 3600,
  "adv:season:%": 36 * 3600,
};

export interface MetaRow {
  resource_key: string;
  last_refreshed_at: number;
  ttl_seconds: number;
  status: string | null;
  last_error: string | null;
}

export type Severity = "ok" | "stale" | "error";

export interface ResourceHealth {
  key: string;
  severity: Severity;
  ageSeconds: number;
  ttlSeconds: number;
  critical: boolean;
  error: string | null;
}

export interface HealthReport {
  status: "ok" | "degraded" | "failing";
  checkedAt: number;
  counts: { ok: number; stale: number; error: number };
  problems: ResourceHealth[];
  /** Row counts for the tables the app cannot function without. */
  tables: Record<string, number>;
  notes: string[];
}

function matches(key: string, pattern: string): boolean {
  // Only '%' is supported, and only as a trailing wildcard — the patterns are
  // ours, not user input, so a full LIKE implementation would be dead code.
  return pattern.endsWith("%") ? key.startsWith(pattern.slice(0, -1)) : key === pattern;
}

/**
 * Keys containing '&' are per-query variants from call patterns the app no
 * longer uses — `rankings:2026&poll=AP Top 25`, `records:2026&conference=SEC`.
 * Four of them have sat in cache_meta in an error state since 11 August,
 * recording a 400 from a request nothing makes any more.
 *
 * They are still reported, because a row that has been broken for two weeks is
 * worth seeing. They just do not escalate to "failing" — a health check that
 * is red on the day it ships, for reasons nobody intends to fix, is a health
 * check everyone learns to ignore.
 */
export function isCritical(key: string): boolean {
  if (key.includes("&")) return false;
  return Object.keys(CRITICAL).some(p => matches(key, p));
}

function criticalMaxAge(key: string): number | null {
  for (const [p, age] of Object.entries(CRITICAL)) if (matches(key, p)) return age;
  return null;
}

/**
 * Classify every tracked resource.
 *
 * An error is an error regardless of age — a refresh that threw five minutes
 * ago is still broken. Staleness is judged against the resource's own TTL with
 * a grace multiplier, because a cron that runs every three hours will always
 * be slightly past a three-hour TTL by the time anyone looks.
 */
export function classifyResources(rows: MetaRow[], nowSec: number): ResourceHealth[] {
  return (rows || []).map(r => {
    const age = Math.max(0, nowSec - Number(r.last_refreshed_at || 0));
    const ttl = Number(r.ttl_seconds || 0);
    const critical = isCritical(r.resource_key);
    let severity: Severity = "ok";
    if (String(r.status) === "error") severity = "error";
    else {
      const limit = criticalMaxAge(r.resource_key) ?? (ttl > 0 ? ttl * STALE_GRACE : Infinity);
      if (age > limit) severity = "stale";
    }
    return {
      key: r.resource_key,
      severity,
      ageSeconds: age,
      ttlSeconds: ttl,
      critical,
      error: severity === "error" ? (r.last_error || null) : null,
    };
  });
}

/**
 * Overall verdict.
 *
 * "failing" is reserved for problems with something CRITICAL. A dead ESPN
 * endpoint we deliberately disabled must not page anyone; a dead betting feed
 * must. Without that distinction the health check gets ignored within a week,
 * which is the same as not having one.
 */
export function overallStatus(resources: ResourceHealth[]): "ok" | "degraded" | "failing" {
  let degraded = false;
  for (const r of resources) {
    if (r.severity === "ok") continue;
    if (r.critical) return "failing";
    degraded = true;
  }
  return degraded ? "degraded" : "ok";
}

export function summarise(resources: ResourceHealth[]) {
  const counts = { ok: 0, stale: 0, error: 0 };
  for (const r of resources) counts[r.severity]++;
  return counts;
}

/** Tables whose emptiness means something is wrong, not merely quiet. */
const KEY_TABLES = ["teams", "games", "team_ratings", "ff_players", "scout_players", "app_assets"];

export async function buildHealth(env: Env): Promise<HealthReport> {
  const db = env.DB;
  const nowSec = Math.floor(Date.now() / 1000);

  const { results } = await db
    .prepare(`SELECT resource_key, last_refreshed_at, ttl_seconds, status, last_error FROM cache_meta`)
    .all<MetaRow>();
  const resources = classifyResources(results || [], nowSec);

  const tables: Record<string, number> = {};
  const notes: string[] = [];
  for (const t of KEY_TABLES) {
    try {
      const row = await db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).first<{ c: number }>();
      tables[t] = Number(row?.c ?? 0);
      if (tables[t] === 0) notes.push(`${t} is empty`);
    } catch (e) {
      tables[t] = -1;
      notes.push(`${t} is missing`);
    }
  }

  const problems = resources
    .filter(r => r.severity !== "ok")
    .sort((a, b) =>
      Number(b.critical) - Number(a.critical) ||
      (a.severity === "error" ? -1 : 1) - (b.severity === "error" ? -1 : 1) ||
      b.ageSeconds - a.ageSeconds);

  return {
    status: overallStatus(resources),
    checkedAt: nowSec,
    counts: summarise(resources),
    problems,
    tables,
    notes,
  };
}
