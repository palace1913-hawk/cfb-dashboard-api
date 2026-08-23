// Cache-aside freshness tracking, backed by the cache_meta table. Every route
// (except /api/scoreboard and /api/live/:gameId, which are intentionally
// never cache-aside'd — see README.md) checks isFresh() before deciding
// whether to hit CFBD or just serve D1.

export async function isFresh(db: D1Database, resourceKey: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT last_refreshed_at, ttl_seconds, status FROM cache_meta WHERE resource_key = ?")
    .bind(resourceKey)
    .first<{ last_refreshed_at: number; ttl_seconds: number; status: string }>();
  if (!row) return false;
  const now = Math.floor(Date.now() / 1000);
  return row.status === "error" ? (now - row.last_refreshed_at < 60) : (now - row.last_refreshed_at < row.ttl_seconds);
}

export async function touch(
  db: D1Database,
  resourceKey: string,
  ttlSeconds: number,
  status: "ok" | "error" = "ok",
  lastError: string | null = null
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `INSERT INTO cache_meta (resource_key, last_refreshed_at, ttl_seconds, status, last_error)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(resource_key) DO UPDATE SET
         last_refreshed_at = excluded.last_refreshed_at,
         ttl_seconds = excluded.ttl_seconds,
         status = excluded.status,
         last_error = excluded.last_error`
    )
    .bind(resourceKey, now, ttlSeconds, status, lastError)
    .run();
}

export async function markError(db: D1Database, resourceKey: string, err: unknown): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `INSERT INTO cache_meta (resource_key, last_refreshed_at, ttl_seconds, status, last_error)
       VALUES (?, ?, COALESCE((SELECT ttl_seconds FROM cache_meta WHERE resource_key = ?), 3600), 'error', ?)
       ON CONFLICT(resource_key) DO UPDATE SET last_refreshed_at = excluded.last_refreshed_at, status = 'error', last_error = excluded.last_error`
    )
    .bind(resourceKey, now, resourceKey, String(err).slice(0, 500))
    .run();
}

// Common TTLs, in seconds, used across routes/cron handlers.
export const TTL = {
  TEAMS: 7 * 24 * 3600,
  SCHEDULE: 6 * 3600,
  RANKINGS: 24 * 3600,
  RATINGS: 24 * 3600,
  RECORDS: 24 * 3600,
  STATS: 24 * 3600,
  PPA: 24 * 3600,
  BETTING: 3 * 3600,
  MATCHUP: 12 * 3600,
  RECRUITING: 7 * 24 * 3600,
};
