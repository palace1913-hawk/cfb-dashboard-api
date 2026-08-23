/**
 * Betting line history.
 *
 * The betting cron fetches every line eight times a day and then discards the
 * previous values by overwriting `betting_lines`. Over a season that is roughly
 * a thousand snapshots per game thrown away — and "line movement" is a feature
 * paid data providers charge for.
 *
 * Appending a row per (game, provider, observation) instead keeps all of it.
 * Nothing else changes: `betting_lines` still holds current values and every
 * existing query against it is untouched.
 */

/** Snapshot the CURRENT contents of betting_lines into the history table. */
export async function snapshotBettingLines(env: Env, season: number): Promise<number> {
  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);

  // Only lines for games in this season, and only where there is actually a
  // number to record — a row of nulls is not a data point, it is noise that
  // would show up later as a phantom movement to nothing.
  const { results } = await db.prepare(
    `SELECT bl.game_id, bl.provider, bl.spread, bl.over_under,
            bl.home_moneyline, bl.away_moneyline
       FROM betting_lines bl
       JOIN betting_games bg ON bg.id = bl.game_id
      WHERE bg.season = ?
        AND (bl.spread IS NOT NULL OR bl.over_under IS NOT NULL
             OR bl.home_moneyline IS NOT NULL OR bl.away_moneyline IS NOT NULL)`
  ).bind(season).all<any>();

  const rows = results || [];
  if (!rows.length) return 0;

  // INSERT OR IGNORE on (game_id, provider, observed_at): if the cron somehow
  // fires twice in the same second, the second one is a no-op rather than an
  // error that would abort the batch.
  const stmts = rows.map(r => db.prepare(
    `INSERT OR IGNORE INTO betting_line_history
       (game_id, provider, observed_at, spread, over_under, home_moneyline, away_moneyline)
     VALUES (?,?,?,?,?,?,?)`
  ).bind(r.game_id, r.provider, now, r.spread ?? null, r.over_under ?? null,
         r.home_moneyline ?? null, r.away_moneyline ?? null));

  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return stmts.length;
}

/**
 * Movement for one game: opening line, current line, and the swing.
 *
 * "Opening" is the earliest snapshot WE hold, not the true market open — the
 * history starts the day this shipped. Labelled `firstSeen` rather than
 * `opening` so nobody reads it as something it is not.
 */
export async function lineMovement(
  env: Env, gameId: number, provider?: string,
): Promise<{
  gameId: number; provider: string | null; samples: number;
  firstSeen: { at: number; spread: number | null; overUnder: number | null } | null;
  latest: { at: number; spread: number | null; overUnder: number | null } | null;
  spreadMove: number | null; totalMove: number | null;
  history: Array<{ at: number; spread: number | null; overUnder: number | null }>;
}> {
  const db = env.DB;
  const { results } = await db.prepare(
    `SELECT observed_at, provider, spread, over_under
       FROM betting_line_history
      WHERE game_id = ?${provider ? " AND provider = ?" : ""}
      ORDER BY observed_at`
  ).bind(...(provider ? [gameId, provider] : [gameId])).all<any>();

  const rows = (results || []) as any[];
  const history = rows.map(r => ({
    at: Number(r.observed_at) || 0,
    spread: r.spread == null ? null : Number(r.spread),
    overUnder: r.over_under == null ? null : Number(r.over_under),
  }));
  const first = history[0] ?? null;
  const last = history.length ? history[history.length - 1] : null;

  const move = (a: number | null | undefined, b: number | null | undefined) =>
    (a == null || b == null) ? null : Math.round((b - a) * 100) / 100;

  return {
    gameId,
    provider: provider ?? (rows[0]?.provider ?? null),
    samples: history.length,
    firstSeen: first,
    latest: last,
    spreadMove: move(first?.spread, last?.spread),
    totalMove: move(first?.overUnder, last?.overUnder),
    history,
  };
}
