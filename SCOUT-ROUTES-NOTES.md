# `src/routes/scout.ts` — implementation notes

Implements every route in `SCOUT-API.md` against the tables in
`scout-schema.sql`. Written but **not run** — there is no live data yet
(`scout_week_stats` is empty until the season starts on 5 Sep 2026), so
everything below is reasoning, not measurement.

Verified: the file typechecks clean under `strict: true` against real `hono@4`
and `@cloudflare/workers-types@4`.

## Wiring

`scoutRoute` is mounted in `src/index.ts`:

```ts
import { scoutRoute } from "./routes/scout";
app.route("/api/scout", scoutRoute);
```

**Preserve those two lines through any further reconciliation of `index.ts`.**
The deployed bundle predates this feature, so an `index.ts` regenerated from it
will not have them, and the whole feature silently 404s.

`import { estimateCurrentWeek } from "../lib/week"` now resolves against the
staged `src/lib/week.ts` — signature `(seasonYear: number, at?: Date): number`,
clamped 1..15. Verified compiling. See "The week estimate is a last resort"
below for how little it is allowed to do.

---

## Deviations from `SCOUT-API.md`

Everything the contract specifies is present with the field names it uses.
The list below is (a) the one genuine collision, (b) places the contract was
silent and a decision had to be made, and (c) additive fields. Nothing
documented was renamed or dropped.

### 1. `/player/:playerId` — the year moved to `season_year`

The contract names the season **rollup object** `season`:

```json
{ "player": {...}, "season": {"games":4, "fpts":62.1, ...}, ... }
```

Implemented literally — `season` is the rollup object. The season *year* is
returned as `season_year` so both can coexist. Every other route returns
`season` as the year, as the contract shows them doing.

### 2. `notes` and `watched` need `?manager_id=`

The contract's `/player` payload includes `notes` and `watched` but never says
whose. Notes are per-manager, so returning anybody's would leak them. Without
`?manager_id=`, `/player/:playerId` returns `notes: []` and `watched: false`
and skips both queries. With it, they are that manager's.

### 3. `/hot` — `window` is accepted but only `3` is real

`scout_season_stats` stores exactly one window: `ppg_last3` / `ppg_prior3` and
`usage_last3` / `usage_prior3`. Honouring `window=2` or `window=5` would mean
re-aggregating `scout_week_stats` across all of FBS inside the request, which
is the thing the design exists to avoid.

So `window` is coerced to an integer and clamped to 1–6, and then ignored: the
response reports `"window": 3` (what was actually used) and
`"requested_window": <n>` (what was asked for). The UI can grey out the other
options, or a future weekly job can write `last2`/`last5` columns and this
becomes a column pick.

### 4. `503` bodies carry `ready:false` and empty containers

The contract specifies 503 when a route needs scored weeks and there are none,
which is the current state of the world. A bare `{error}` at 503 is hard to
distinguish from the API being down, so the body is:

```json
{ "error":"No scored weeks yet this season.", "ready":false, "season":2026,
  "hot":[], "not":[], "metric":"fpts", "scope":"all", ... }
```

The echoed params and empty arrays let the page render its preseason state
straight from the 503 without special-casing the status.

Only `/hot` and `/top` gate on `ready`. `/meta` never does (it is the route you
ask to find out). `/player`, `/schedule-strength`, `/watchlist`, `/notes` and
the write routes all work before kickoff — rosters and schedule strength are
ingested preseason, so those routes return real data with an empty `gameLog`
and null trends rather than a 503.

### 5. Input handling choices the contract did not specify

| Input | Behaviour | Why |
|---|---|---|
| `position` outside `QB\|RB\|WR\|TE` | **400** | Silently ignoring a typo'd filter returns all of FBS and looks like a data bug. `""`, `all`, `any`, `*` mean "no filter" and are not errors. |
| `note` > 2000 chars | **400**, not truncated | Silently eating the tail of someone's scouting note is worse than making them shorten it. |
| `grade` outside the whitelist | **400** | Whitelist is `A+ A A- B+ B B- C+ C C- D+ D F` (the schema comment's "A+ .. F"). |
| missing / unknown `manager_id` | **400** | Matches deployed `favorites.ts`. 403 is reserved for the wrong-owner case the contract names. |
| unknown `team` on `/schedule-strength` | **404 "unknown team"** | The contract lists 404 for unknown *player*; same idea. A real team with no games in the requested week range returns `games: []` and `avg_opp_def_rank: null` — that is data, not an error. |
| `week`, `from`, `to`, `limit`, `min_games` | `Math.trunc(Number(x))` then clamped | `week`/`from`/`to` to 1–15, `limit` to 1–50, `min_games` to 0–15. Unparseable falls back to the default rather than reaching SQL. |
| `season` | `ff_config.season` → `CFBD_SEASON`, overridable by `?season=` (2000–2100) | Same precedence `fantasy.ts` uses, so scouting and the league never disagree about the year. |

All SQL uses bound parameters. The only interpolated fragments are `?`
placeholder runs sized to an array's length, and column names picked from
internal constants (`s.trend` / `s.usage_trend`) — never user strings.

### 6. Zero-game players: in or out

- **`/hot`** — `INNER JOIN` from `scout_season_stats`, plus
  `trend IS NOT NULL`. A player with no rollup row has no trend to rank, and
  the `IS NOT NULL` guard matters most for the `not` list: SQLite sorts NULLs
  first on `ASC`, so without it "who's not" would be a list of people who never
  played. `min_games` (default 2) is applied with `COALESCE(s.games,0)`.
- **`/watchlist`** — `LEFT JOIN` onto the rollup, no `min_games`. The contract
  calls the watchlist a season tracker, so a player you are watching *because*
  he hasn't played yet must still appear. Trends come back `null`, `latest`
  comes back `null`.
- **`/player`** — `LEFT JOIN`. Counters (`games`, `fpts`, `ppg`, `best`,
  `floor`, `boom`) default to `0`; genuinely unknown values (`usage_avg`,
  `ppa_avg`, `trend`, `usage_trend`, `buy_sell`) stay `null` rather than
  becoming a misleading `0`.
- **`/top`** — driven from `scout_week_stats`, so only players who played that
  week can appear at all.
- **`/notes`** — `LEFT JOIN scout_players`, so a note survives its player
  dropping off a roster refresh (`name`/`team` come back `null`).

### 7. `note_count` / `watched` cost nothing without `manager_id`

Never a subquery per row. Both default to `0` / `false` in JS, and only when
`manager_id` is supplied does `decorate()` run **two** queries total —
`COUNT(*) … GROUP BY player_id` and a watchlist probe — each with one
`player_id IN (?,?,…)` list covering every row on the page. `/hot` decorates
`hot` and `not` in a single combined pass (two queries, not four); `/top`
decorates all four position lists at once.

### 8. `usage` and `ppa` are season-to-date snapshots, and every response says so

This is the one thing most likely to be misread by whoever builds the UI.

`lib/scout.ts` takes usage from CFBD `/player/usage` and PPA from
`/ppa/players/season`. **Both endpoints are season-to-date, and CFBD has no
per-week usage endpoint at all.** So the values in `scout_week_stats.usage` and
`.ppa` are a season-to-date *snapshot stamped onto that week's row* — not that
week's usage and not that week's PPA. `fpts` is genuinely per-week.

The contract names these fields `usage` and `ppa` on `/top` rows and in the
`/player` game log, and a front-end is being built against those names, so they
keep their names. What changed is that every response carrying them now also
carries a `stat_basis` object:

```json
"stat_basis": {
  "fpts": "per_week",
  "usage": "season_to_date_snapshot",
  "ppa": "season_to_date_snapshot",
  "usage_trend": "smoothed_snapshot_delta",
  "note": "usage and ppa are season-to-date snapshots stamped on each week's row, not per-week values"
}
```

It is on `/top`, `/player`, `/hot` and `/watchlist` (including their 503
bodies), so the UI can label the column correctly without hardcoding the
caveat. A game-log column headed "Usage" with no qualifier would be flatly
wrong — it is a running season figure that only ever drifts.

Knock-on effects, all of which the routes already tolerate:

- **`usage_trend` is real but smoothed.** `usage_last3` vs `usage_prior3`
  compares snapshot to snapshot, so it lags a true usage spike by a week or
  two. `/hot?metric=usage` is therefore a slower-moving list than
  `/hot?metric=fpts`, not a broken one. Worth saying in the UI copy.
- **`buy_sell` is weak early and often null.** `computeBuySell` uses `ppa_avg`
  when at least half a position group has it, and falls back to points per unit
  of usage otherwise; it skips players under 2 games and groups under 3
  players. So it is `null` before either ingest job lands, and merely
  usage-derived until the PPA job has run once. Every route returns it as
  `null` rather than `0` in that state — `0` would read as "fairly valued",
  which is a different claim from "we don't know yet".

### 9. The week estimate is a last resort

`estimateCurrentWeek()`'s own comment says it is deliberately approximate and
must never drive anything user-visible. It is called in exactly one place here,
inside `readiness()`, and only when `scout_week_stats` is empty:

```ts
if (latestWeek > 0) { currentWeek = latestWeek;  currentWeekSource = "data"; }
else                { currentWeek = estimate(); currentWeekSource = "estimate"; }
```

- **`/top`** never consults it. The default week is `latestWeek` — the last
  week actually present in `scout_week_stats`. With no data the route 503s
  rather than showing a guessed week's worth of nothing.
- **`/hot`** echoes `week: latestWeek || null`, never the estimate.
- **`/player`**'s `schedule` block starts at `upcomingWeek`
  (`latestWeek + 1`, or 1 preseason) so "remaining schedule" is derived from
  results, not the calendar.
- **`/meta`** returns `currentWeek` alongside `currentWeekSource`
  (`"data" | "estimate"`) and `upcomingWeek`. The UI should not print a week
  number as fact when the source is `"estimate"` — today, preseason, it always
  is.

### 10. Additive fields

Safe for a front-end built against the doc, and cheap because they are already
in the rows being read: `conference`, `trend`, `buy_sell` and `ppg` on
hot/not/watchlist rows; `rank` and `opponent` on `/top` rows; `latestWeek` on
`/meta`; `currentWeekSource` and `upcomingWeek` on `/meta`; `stat_basis` on
`/top`, `/player`, `/hot` and `/watchlist`; `ready` on most responses; `ranked_games` and the echoed `from`/`to`
on `/schedule-strength`; `added_at` on watchlist rows; `name`/`team`/`position`
on `/notes` rows; `height`, `weight`, `poll_rank` on the player object.

### 11. Smaller decisions worth knowing

- `DELETE /note/:id` reads the row first so it can answer 404 (no such note)
  vs 403 (not yours) instead of `ok:true` to both. The `DELETE` still carries
  `AND manager_id = ?` — the read is not the authorisation, the write is.
- `POST /watchlist` with `remove:true` is idempotent and does **not** 404 on a
  player who was never watched; a double-tap of the toggle must not error.
  Adding *does* 404 on an unknown `player_id`.
- The note id comes from `res.meta.last_row_id` on the D1 `run()` result,
  defaulting to `null` if absent rather than throwing.
- `/watchlist`'s "latest grade" query resolves ties on `created_at` by taking
  whichever row SQLite returns last. Two grades on the same player in the same
  second is not a case worth more code.
- `/top` runs one statement per position in a single `db.batch()` rather than
  one window function — see the performance section. Its `ORDER BY` is the bare
  `w.fpts`, deliberately not `COALESCE(w.fpts, 0)`: a function around the
  column would make `idx_scout_week_fpts` unusable for ordering and undo the
  rewrite. The `COALESCE` stays on the SELECTed copy so the JSON never carries
  a null `fpts`.

---

## Indexes these queries depend on

All of these are now in `scout-schema.sql`. The three added for this feature
are marked **new** and each carries a comment in the schema naming the query it
serves.

| Index / PK | Used by |
|---|---|
| `scout_players` PK `(season, player_id)` | `/player`, `playerExists`, the join probe in `/hot` and `/top` |
| `idx_scout_players_team (season, team)` | `team=` filters, unknown-team check on `/schedule-strength` |
| `idx_scout_players_conf (season, conference, position)` | `conference=` + `position=` filters, `DISTINCT conference` in `/meta` |
| `scout_week_stats` PK `(season, week, player_id)` | point lookups |
| **new** `idx_scout_week_fpts (season, week, fpts)` | `/top` — lets each per-position `ORDER BY fpts DESC LIMIT n` walk the week backwards and stop early |
| **new** `idx_scout_week_player (season, player_id, week)` | `/player` game log; the latest-scored-week lookup in `/watchlist` |
| `idx_scout_season_trend (season, trend)` | `/hot?metric=fpts` ordering |
| **new** `idx_scout_season_usage (season, usage_trend)` | `/hot?metric=usage` ordering |
| `scout_schedule_strength` PK `(season, team, week)` | `/schedule-strength`, the `schedule` block on `/player` |
| `scout_watchlist` PK `(manager_id, season, player_id)` | `GET /watchlist`, the `watched` probe, the `POST` insert/delete |
| `idx_scout_notes_player (manager_id, season, player_id, created_at)` | `/notes`, `note_count`, the latest-grade subquery, `/player` notes |
| `scout_notes` PK `id` | `DELETE /note/:id` |
| `ff_managers` PK `id` | `requireManager` on every per-manager route |

Why the two new `scout_week_stats` indexes are not optional:

- The PK's leading `(season, week)` is unusable for any query that fixes
  `player_id` and leaves `week` open, which is both the `/player` game log and
  `/watchlist`'s latest-week lookup. Without `idx_scout_week_player` they
  full-scan a table heading for ~200k rows by December.
- `idx_scout_week_fpts` is what makes the `/top` rewrite actually pay. Without
  it each of the four queries still sorts the week; with it each one seeks to
  `(season, week)` and walks the index in reverse, stopping after `limit` rows
  of the position it wants.

Nothing else was added. `idx_scout_week_team` is left alone (it serves the
ingest side), and no index was added for `/watchlist`'s `ORDER BY s.trend` —
that sorts tens of rows, not thousands.

**One structural improvement deliberately not made:** `position` lives on
`scout_players`, not `scout_week_stats`, so `/top`'s per-position queries scan
the week's fpts order and probe the player table until they have enough of the
position they want. High-scoring groups (QB) terminate almost immediately; TE
scans furthest. Denormalising `position` into `scout_week_stats` would let
`(season, week, position, fpts)` answer each query with a pure index seek, but
that is an ingest-side change owned by `lib/scout.ts`, not something to smuggle
in from the read path.

---

## Most likely to be slow at full FBS scale

Roughly 138 teams → ~15k skill players, ~6–10k of them with a stat line in any
given week, ~200k `scout_week_stats` rows by the end of the season. Nothing
here has been measured — there is no data yet. Ordered worst first.

**1. `GET /hot?scope=all`.** Now the worst one. The filter columns live on
`scout_players` and the sort column on `scout_season_stats`, so SQLite can use
an index for one or the other but not both. With `position=` set it will likely
drive from `idx_scout_players_conf`, read every QB in FBS, join each to the
rollup by PK, then sort — the `LIMIT` cannot short-circuit. Two of these run per
request (hot + not), batched into one round trip. Conference- and team-scoped
requests are an order of magnitude cheaper because the filter cuts first, which
is an argument for the UI defaulting to a scope rather than to `all`.

If it needs fixing later, the clean answer is a covering index on the rollup
that includes the filter columns — which means denormalising `conference` and
`position` into `scout_season_stats`, again an ingest-side change.

**2. `GET /meta`.** `GROUP BY team` over all ~15k `scout_players` rows plus two
more scans of the same table, on every page load, to produce a list that
changes at most once a week. Cheap per call, wasteful in aggregate, and it is
the first request every page makes. Either add a `Cache-Control` header or have
the weekly job materialise a `scout_meta` row.

**3. `GET /top`.** Was #1; rewritten. Four `ORDER BY fpts DESC LIMIT n`
statements in one `db.batch()`, each able to stop early against
`idx_scout_week_fpts`. Remaining cost is the position probe described above —
bounded by how deep into the week's scoring order the rarest requested position
sits, rather than by the size of the week. Worth re-checking against real week-1
data in September, because that is the assumption most likely to be wrong.

**4. `GET /player/:playerId`.** Five statements: the player+rollup join, then
game log, schedule, notes and the watchlist probe batched. All index-served now
that `idx_scout_week_player` exists. This is the most-visited page in the
feature, so it is worth keeping an eye on even though nothing in it looks hot.

**5. `GET /watchlist` — the `MAX(week)` correlated subquery.** Bounded by
watchlist size (tens of players, not thousands) and index-served, so tolerable.
The alternative — pull every week row for the watched set and reduce in JS —
trades D1 reads for Worker CPU and only wins if watchlists get long.

**6. `decorate()`.** Two extra queries per request with an `IN` list of up to
200 ids on `/top` (4 positions × limit 50). Both are index-prefix scans of one
manager's own rows, so the cost is real but small — and it is zero when
`manager_id` is absent, which is the common case for a signed-out reader.

### Not a concern

`/schedule-strength`, `POST /note`, `DELETE /note/:id`, `POST /watchlist` and
`GET /notes` are all point lookups or short index-prefix scans against tables
that stay small (one row per team per week; one row per note).

---

## Typecheck

`npx tsc -p tsconfig.json` in `/home/claude/cfb/build`, TypeScript 5.9.3,
`strict: true`, against `hono@4.13.3` and
`@cloudflare/workers-types@4.20260702.1` — the real tree and the repo tsconfig,
not a stub.

**0 errors in `src/routes/scout.ts`.** Also 0 in `src/lib/scout.ts` and
`src/cron/refreshScout.ts`.

23 errors remain, none in scout files and none introduced here. 22 are `TS2307
Cannot find module` for route and cron modules that exist in neither the repo
snapshot nor the uploads (`routes/teams`, `schedule`, `rankings`, `ratings`,
`records`, `stats`, `ppa`, `betting`, `matchup`, `recruiting`, `scoreboard`,
`live`, `lib/db`, `cron/refreshRecruiting`, `cron/refreshScoreboard`); the last
is `TS7006` on an implicit `any` in `src/cron/refreshDaily.ts:18`. The tree
cannot compile clean until those files are reconstructed from the deployed
bundle.

`src/routes/scout.ts` imports only `hono` and `../lib/week`, both of which
resolve, so its clean result is genuine rather than an artefact of the
unresolved modules elsewhere.
