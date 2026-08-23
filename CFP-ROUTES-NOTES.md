# `src/routes/cfp.ts` — implementation notes

Implements every route in the "API — `/api/cfp`" section of `CFP-SPEC.md`
against the tables in `cfp-schema.sql`. Written but **not run**: there is no
live data yet (the season starts 5 Sep 2026, `cfp_rankings` is empty, and the
weekly job has never run), so everything below about performance is reasoning,
not measurement.

881 lines. Typechecks clean — see "Typecheck" at the bottom for the one
outstanding error, which is not in this file.

## Wiring

Not yet mounted. `src/index.ts` needs these two lines, and the feature 404s
without them:

```ts
import { cfpRoute } from "./routes/cfp";
app.route("/api/cfp", cfpRoute);
```

Left undone deliberately — `index.ts` is the file `PRODUCTION-DRIFT.md` says
was rebuilt from the deployed bundle, and an unrelated agent is editing the CFP
feature in parallel. Adding the mount is a one-line change; silently colliding
on `index.ts` is not worth saving it. **Preserve those two lines through any
further reconciliation of `index.ts`**, for the same reason the scout notes say
it about theirs.

The AI binding is **not** declared in `src/types.d.ts` (which has only `DB`,
`CFBD_API_KEY`, `CFBD_SEASON`). `env.AI` is therefore reached through a
narrow cast inside `hasAiBinding()` rather than by widening the global `Env`
here — `src/lib/cfp.ts` is being written at the same time and also needs `AI`,
and two files both adding `AI: Ai` to the same `declare global` block is a
duplicate-identifier error. **Whoever lands first should add it to
`types.d.ts`; the cast in this file keeps working either way.**

---

## Deviations from `CFP-SPEC.md`

Every field the contract shows is present under the name it uses. The list
below is (a) places the contract was silent and a decision had to be made and
(b) additive fields. Nothing documented was renamed or dropped.

### 1. `?source=model|ai` nulls the other list — it does not empty it

The contract only shows the both-sources response. Asked for one source, the
response keeps the same top-level shape but the source you did not ask for is
`null`, not `[]`:

```json
{ "source": "model", "model": [...], "ai": null, "disagreements": null }
```

`[]` would claim "the AI ran for this week and ranked nobody", which is exactly
the misleading empty array the brief rules out. `null` means "not requested".
`disagreements` is `null` for the same reason: a disagreement set computed
against a list that was never fetched is not an empty comparison, it is no
comparison. With `source` omitted, all three are always arrays.

### 2. `disagreements[].gap` is absolute, and `favors` carries the direction

The contract's example (`Texas`, model 4, AI 11, gap 7) is sign-ambiguous, and
the brief says "sorted by absolute rank gap descending". `gap` is therefore
`Math.abs(aiRank - modelRank)` — always positive, matching the example — and an
additive `"favors": "model" | "ai"` says which source ranks the school higher,
which the absolute value throws away and the page would otherwise recompute.

Threshold is `gap >= 3` as specified. Ordering is gap descending, then the
better of the two ranks ascending (a 4-vs-11 fight outranks an 18-vs-25 one),
then school name — the last two purely so the order is stable across requests
instead of inheriting SQLite's row order.

A school ranked by only one source is skipped, per "schools present in both".

### 3. `firstRound` is derived from seed numbers, not from `cfp_bracket.opponent`

The 2026 rules fix the pairing (5v12, 6v11, 7v10, 8v9, better seed hosts), so
the four matchups are built from the seed map rather than trusting the stored
`opponent` column. A half-written bracket then loses one *game*, not the whole
bracket. `seeds[].opponent` and `seeds[].host` are still returned verbatim as
the job wrote them; when the stored `opponent` contradicts the derived pairing,
that game carries `"pairingMismatch": true` — that disagreement is a compute
bug and should be loud, not papered over.

`bye` and `host` are `INTEGER DEFAULT 0` in the schema and are returned as
booleans, since that is what the page will branch on.

### 4. Status codes: what 503s and what does not

Per the contract, `503` means `ready:false`. The distinction implemented is:

| condition | status | flags |
|---|---|---|
| no ranking rows for the season at all | 503 | `ready:false`, empty containers |
| `cfp_*` tables missing (migration unrun) | 503 | `ready:false` + `detail` |
| season under way, but the asked week has no rows | 200 | `ready:true`, `weekHasData:false` + `note` |
| season under way, bracket partial or absent | 200 | `ready:true`, `bracketReady:false` + `note` |
| unknown `?source=` | 400 | |
| missing `?school=` | 400 | |
| `?school=` not in `teams` (and `teams` is populated) | 404 | |
| bad `admin_key` | 403 | |

`ready` is about `cfp_rankings` only. Games can be played and ratings ingested,
but until the job writes a ranking there is nothing to project.

Every 503 body carries `ready:false`, `season`, and every container the page
maps over, so the preseason state renders without special-casing the status.

`GET /meta` never 503s: it is the route the page asks first to find out whether
anything else is worth asking for, so it answers during preseason, before the
migration has run, and with no AI binding bound.

### 5. `?week=` is clamped, never rejected; `?limit=` is coerced

`week` is clamped to `0..20` (0 because CFBD has a week 0 and `/meta` reports
week 0 preseason; 20 because the regular season ends at 15 and conference
championship week lands at 16, with headroom). A stale bookmark at `week=40`
shows week 20's data — empty, with `weekHasData:false` — rather than an error
page. A **non-numeric** week is treated as absent and falls through to the
latest week with data. `weekSource` (`"query"` / `"clamped"` / `"latest"`) says
which happened, so the page never has to guess whether the week it asked for is
the week it got.

Omitted `week` resolves per scope: `/rankings?source=ai` defaults to the AI's
own latest week, not the overall latest, so a week where only the model ran
does not render as an empty AI column. `/bracket` defaults to the **model's**
latest, because the bracket is built from the model ranking.

`limit` (additive, `/rankings` only) defaults to 25 and is clamped to `1..50`.

### 6. `/history` returns two series plus the union of weeks

The contract says only "that team's rank by week, both sources". Implemented as
`model: [...]`, `ai: [...]` and `weeks: [...]` — the sorted union — because the
two series can have different weeks whenever an AI run failed, and the
sparkline needs one shared x-axis. Additive `bestRank: {model, ai}` and
`conference` are computed from rows already in memory.

An unranked-but-real school returns `200` with empty series and
`ranked:false`, not `404`; `404` is reserved for a school that is not in
`teams` at all (a typo). If `teams` is itself empty, no `404` is invented.

### 7. `/admin/run` reports the run log, and does not double-write it

Order inside the handler is load-bearing: parse body → check `admin_key`
against `ff_config` → validate `source` and `week` → *only then* compute. A
wrong key costs exactly one indexed lookup on `ff_config` and never reaches a
`cfp_*` table or a paid model call.

`source` accepts `model | ai | both` (default `both`), whitelisted separately
from the storage-level `model | ai` whitelist since `both` is not a stored
value. Sources run in a loop with an independent `try` each, so an AI failure
never cancels a model run and vice versa.

Writing `cfp_runs` is `lib/cfp.ts`'s job. The route writes a row **only when a
call throws**, on the theory that a throw can escape before the lib logs
anything, and a run that happened must never leave the log silent. That write
is `INSERT OR REPLACE` on PK `(season, week, source)`, so if the lib did log
first, the thrown message overwrites it — the outer error is the more useful
truth. It is itself `.catch()`ed, because failing to log must not turn a
partially successful run into a 500.

The response then reads `cfp_runs` back for that `(season, week)` and returns it
as `log`, so "what actually ran" is reported from the database rather than from
this request's own optimism. `ran[]` is the per-source outcome
(`ok` / `error` / `skipped`) with elapsed ms; `ok` at the top level is true if
at least one source succeeded.

`source: "ai"` with the AI switched off returns `status: "skipped"` with a
reason, not an error — `skipped` is a status `cfp_runs` already models, and it
distinguishes `cfp_config.ai_enabled = '0'` from a missing binding.

Omitted `week` resolves to the latest **played** week (max `week` in `games`
where `completed = 1`); preseason that falls back to `estimateCurrentWeek()`.
This is the only place in the file the calendar estimate decides anything, and
`weekSource` reports it as `"estimate"` when it did.

### 8. Additive fields, by route

- `/meta`: `latestWeek`, `weeks[]`, `bySource`, `lastRunStatus`, `lastRunWeek`,
  `aiBinding`, `latestPlayedWeek`, `currentWeek`, `currentWeekSource`, `label`.
  `aiEnabled` is `cfp_config.ai_enabled` **AND** the binding actually existing —
  a config flag with no binding still cannot run; `aiBinding` separates the two.
- `/rankings`: `weekSource`, `source`, `limit`, `label`, `ready`, `weekHasData`,
  `note`. Rows additionally carry `prev_rank` and `score` (`score` is `NULL` on
  every AI row by schema design).
- `/bracket`: `weekSource`, `label`, `ready`, `seedingRule: "straight"`,
  `bracketReady`, `byeSeeds[]`, `missingSeeds[]`, `expectedByes`, `note`.
  `seedingRule` is stated in the payload so the page can caption the 2026 change
  without hardcoding a rule that changed this year.
- `/history`: `weeks[]`, `conference`, `bestRank`, `ranked`, `latestWeek`, `note`.
- Every read route carries `label: "projection" | "committee-window"`, switching
  at week 10. `CFP-SPEC.md` is explicit that pre-November output must be
  labelled a projection rather than a committee ranking, so the label ships with
  the data instead of the page needing to know the committee's calendar.

### 9. Input handling

- `source` never reaches SQL as text from the request. It is matched against
  the literal tuple `["model","ai"]` and the matched **constant** is bound.
- Every other user value (`week`, `limit`, `season`, `school`, `admin_key`) is
  a bound `?` parameter. There is no string interpolation into SQL anywhere in
  the file — no dynamic `IN (...)` lists, no dynamic table or column names.
- `season` follows the deployed precedence (`?season=` if it parses as
  2000..2100, else `ff_config.season`, else `env.CFBD_SEASON`, else this year)
  so the CFP page and the rest of the dashboard can never disagree about the
  year.
- Every nullable column — `delta`, `prev_rank`, `sos_rank`, `score`, `reason`,
  `note`, `conference`, `model_rank`, `ms` — goes through `intOrNull` / `r2` /
  `?? null`. Counters (`wins`, `losses`) coerce to `0`, since a team with no
  games has zero wins, but a team with no previous week has *no* delta and
  printing `0` there would claim it held its place.

---

## Indexes these queries depend on

Everything below already exists in `cfp-schema.sql` or `schema.sql` except the
one recommendation in bold.

| Query | Index used | Fit |
|---|---|---|
| `/rankings` main read | `idx_cfp_rank (season, week, source, rank)` | Exact. Three equality columns then the sort column — a range scan in `ORDER BY` order, so `LIMIT 25` stops early with no sort step. |
| `/bracket` seeds | `cfp_bracket` PK `(season, week, seed)` | Exact. Equality prefix, `ORDER BY seed` free. |
| `/bracket` bubble | `cfp_bubble` PK `(season, week, rank)` | Exact. Same shape. |
| `/admin/run` log read-back | `cfp_runs` PK `(season, week, source)` | Exact prefix. |
| `/meta` last runs | `cfp_runs` PK | Season-prefix scan (≤ ~40 rows/season) then an in-memory sort by `done_at`. |
| `/meta` week list | `idx_cfp_rank` | `DISTINCT week` over the season range, in index order. |
| `readiness()` counts | `idx_cfp_rank` / PK | Season-prefix range scan. `MAX(week)` is an index seek; the `GROUP BY source` sorts, because the index orders `week` before `source`. |
| `readiness()` weeks played | `idx_games_season_week (season, week)` | Season-prefix scan of that season's games. `season_type` and `completed` are unindexed filters applied per row. |
| `/history` | **none past `season`** | See below. |
| `/history` unknown-school check | none — `teams` has only `idx_teams_conference` | Full scan of `teams` (~270 rows), and only on the miss path. |
| `ff_config` / `cfp_config` reads | PK on `key` | Point lookup / 7-row table read. |

**Recommended addition** (the only index this file wants that does not exist):

```sql
CREATE INDEX IF NOT EXISTS idx_cfp_school ON cfp_rankings (season, school, week);
```

`/history` filters on `(season, school)`. `cfp_rankings`' PK is
`(season, week, source, school)` and `idx_cfp_rank` is
`(season, week, source, rank)` — `school` is not a usable prefix in either, so
the query scans every row for the season. It is the only query in the file with
no index behind its predicate.

---

## Which queries will be slowest

In order, at full-season scale (~25 rows × 2 sources × ~16 weeks ≈ 800 rows in
`cfp_rankings`; ~900 FBS games in `games`).

1. **`readiness()`'s `games` aggregate — the one that matters, because it runs
   on every route.** `COUNT(DISTINCT week)` over a whole season of `games` with
   `season_type` and `completed` as unindexed filters is ~900 rows read per
   request, on `/meta`, `/rankings`, `/bracket` and `/history` alike. Every other
   query in this file reads tens of rows; this one reads hundreds. If D1 row
   reads become a concern, this is the first thing to fix, and the fix is to
   store `weeksPlayed` in `cfp_config` when the weekly job runs and read it as a
   point lookup — the value only changes when a week completes.

2. **`/history`'s main read.** ~800 rows scanned to return ~32, for the missing
   index above. Small in absolute terms, but it is the one query whose cost
   grows with the season while returning a fixed-size answer, and the sparkline
   is likely to be requested per team from a list view — 25 teams on one page
   would be 25 × 800 rows. Add `idx_cfp_school` before that page ships.

3. **`readiness()`'s `GROUP BY source`.** A season-range scan of `cfp_rankings`
   plus a sort, because `idx_cfp_rank` orders `week` before `source`. ~800 rows
   late in the season. Cheap now; it exists only to resolve the per-source
   default week, and could be folded into the same stored-counter fix as (1).

4. **`/meta`'s two extra reads** (`cfp_runs` season scan, `DISTINCT week`).
   Both are tens of rows. Listed only because `/meta` issues four statements
   total and is the page's first request.

5. **`/rankings` and `/bracket` themselves — not a concern.** Both are exact
   index prefix matches returning ≤ 25 and ≤ 12 rows, and both issue their two
   statements through `db.batch()` (one D1 round trip, not two). `/rankings` is
   the page's main request and is about as cheap as a two-list read gets.

`/admin/run` is deliberately excluded from this ranking: its cost is entirely
`computeModelRanking()` / `computeAiRanking()`, which walk all of FBS and call a
paid model. The route's own SQL is three point lookups. That is also why the key
check comes before any of it.

### Not a concern

- No route aggregates across teams or recomputes a ranking in a request. The
  API reads what the job wrote; that is the rule the whole file is built on.
- `disagreementsOf()` is O(n) over ≤ 25 rows with a `Map`, on data already in
  memory. It is not a query.
- No route issues a query per row. The largest statement count in the file is
  four (`/meta`), and the two-list reads go through `batch()`.

---

## Typecheck

```
npx tsc --noEmit -p tsconfig.repo.json
```

**Current output — two errors, both the same cause, neither in this file:**

```
src/routes/cfp.ts(3,10): error TS2305: Module '"../lib/cfp"' has no exported member 'computeModelRanking'.
src/routes/cfp.ts(3,31): error TS2305: Module '"../lib/cfp"' has no exported member 'computeAiRanking'.
```

`src/lib/cfp.ts` is being written by another agent right now and is still
growing; at the time of writing it exports the config, types and scoring
helpers but has not yet defined the two entry points. **No stub was created** —
a placeholder in `src/lib/` would later be mistaken for the real module. The
errors clear on their own when that file lands with the agreed signatures
`(env, season, week)`.

**`src/routes/cfp.ts` is otherwise clean.** Verified by copying the tree to a
scratchpad, dropping in a throwaway two-line stub for `../lib/cfp` there, and
running both configs: `tsconfig.repo.json` exits 0, and `tsconfig.json`
(`strict: true`) reports 0 errors in this file. The scratchpad copy was deleted.
The only assumption that carries risk is the return type — the result of each
compute call is captured as `any` and passed through to the response as
`result`, so whatever `lib/cfp.ts` chooses to return (including `void`)
compiles and is reported without a route change.
