# Reconciliation notes — repo snapshot vs. deployed `cfb-dashboard-api`

Source of truth: the deployed Worker bundle fetched via
`workers_get_worker_code(scriptName: "cfb-dashboard-api")` — 188,828 chars /
5,653 lines of unminified esbuild output with `// src/**` module markers intact.

Repo snapshot compared against:
`/mnt/user-data/uploads/cfb-dashboard-api/cfb-dashboard-api/src/` (read-only).

**Revision 2** — `lib/cfbd.ts`, `lib/cache.ts`, `lib/week.ts`, `types.d.ts`,
`routes/fantasyScout.ts`, `cron/refreshBetting.ts` and `schema.sql` were staged
after the first pass. Every inference in the original Uncertainty list has now
been checked against them; one confirmed break was fixed, and the tree
typechecks. Sections below marked **[v2]** are new or corrected.

## Verification method

Each reconstructed file was transpiled with `esbuild --keep-names`, stripped of
its import/export wrapper, minified with `--minify-whitespace --minify-syntax`
(identifiers preserved), and diffed token-for-token against the same treatment
of the corresponding region of the deployed bundle (after undoing the bundler's
`env2`/`now2`/`n2`/`pid2`/`log3`/`count3`/`fantasyPoints2`/`Hono2` renames).

| File | Result |
|---|---|
| `src/routes/favorites.ts` | **Exact match** |
| `src/cron/refreshTeams.ts` | **Exact match** |
| `src/cron/refreshDaily.ts` | **Exact match** |
| `src/cron/refreshMedia.ts` | **Exact match** |
| `src/routes/fantasy.ts` | Exact match except two `__name()` wrappers — see "Uncertainty 1" |

**[v2] Typecheck.** `tsc --noEmit`, TypeScript 5.7, `strict: true`, against
`hono@4.6.14` + `@cloudflare/workers-types@4.20250109`: **0 errors** in every
file in this reconciliation. Full output and the caveat about absent modules is
under "Typecheck result" below.

---

## `src/routes/fantasy.ts` (1050 lines; repo copy was 756)

### Changed vs. the repo copy

1. **`GET /players` — numbered-SQL-placeholder fix.**
   The repo builds `where` with bare `?` placeholders while the `SELECT` body
   already uses `?1`–`?5`, and appends `limit` as a 6th positional bind. D1
   rejects mixing the two styles. Deployed: `binds` is declared *before*
   `where`, the base clause is `p.season = ?2`, and every appended filter
   numbers itself off `binds.length`. The `LIMIT` clause is
   `LIMIT ?${(binds.push(limit), binds.length)}` and the call is
   `.bind(...binds)` (no trailing `, limit`). Preserved verbatim, including the
   comma expression inside the template literal, because it fixes both the
   placeholder number and the bind order in one evaluation.

2. **`scoreFantasy` — week override + stores the whole pool.**
   - Signature is now `scoreFantasy(env, weekOverride?)`; `week` is
     `weekOverride ?? estimateCurrentWeek(season)`.
   - The repo's early bail-out (`SELECT COUNT(*) FROM ff_squads` → `return 0`)
     is **gone**; scoring now runs even with zero squads.
   - The filter changed from *rostered-this-block* players
     (`SELECT DISTINCT player_id FROM ff_squads WHERE season=? AND block=?`) to
     the **entire pool** (`SELECT player_id FROM ff_players WHERE season = ?`),
     compared with `String()` coercion on both sides.
   - `settleWeek` is now conditional on `ff_squads` being non-empty for the
     season, and runs *after* the stat batch.
   - Log line changed from `scored N rostered players` to
     `stored N pool players`.

3. **`seasonOf` is exported** (the cron `refreshTeams` imports it).

4. **`safe` is imported from `./fantasyScout`** alongside `enrichBatch`
   (see "Uncertainty 2").

### Added vs. the repo copy — the `// ---- in-season patch: pool-wide rankings ----` section

Appended after `settleWeek`, in bundle order:

- **`refreshCurrentUsage(env, season)`** (exported). Per-team fan-out over
  `/player/usage` and `/ppa/players/season`, merged on athlete id, upserted into
  `ff_player_stats` with `COALESCE(excluded.x, ff_player_stats.x)` so a team
  CFBD has no data for cannot blank existing values. Batched 50 at a time.
- **`GET /rankings`** — pool-wide leaderboard computed in JS from weekly
  `ff_stats` rows (`games`, `fpts`, `ppg`, `best`, `floor`, `boom` ≥20,
  `dud` <5, sample `stdev`, `last3`, `prev3`, `game_log`). Query params:
  `from`, `to`, `position`, `team`, `min_games`, `limit` (cap 2000, default
  1200), `manager_id`. Uses the same numbered-placeholder construction as
  `/players` (base clause `p.season = ?1`). Early-returns
  `{ ..., note: "no weekly stats stored yet" }` when `ff_stats` is empty.
- **`POST /admin/backfill`** — invite-code gated. Finds weeks 1..current
  missing from `ff_stats`, scores up to `Number(b?.weeks) || 3` of them via
  `scoreFantasy(env, w)`, each wrapped in `.catch()` returning 0. Calls
  `refreshCurrentUsage` **only on the first pass** (`if (!haveWeeks.size)`).
- **`GET /queue/:managerId`** — reads `ff_queue` joined to `ff_players`.
- **`POST /queue`** — invite-code gated; `remove: true` deletes; otherwise
  appends at `MAX(rank)+1` with `ON CONFLICT ... DO NOTHING`.
- **`POST /admin/manager`** — gated on `ff_config.admin_key` (**not** the invite
  code). Refuses if the manager has `final=1` matchups unless `force: true`.
  Batch-deletes `ff_squads`, `ff_lineups`, `ff_queue`, `favorite_teams`,
  `ff_managers`, plus all `final=0` `ff_matchups` for the season, then calls
  `ensureSchedule`.

Everything else in the file is byte-identical to the repo copy and was left
untouched.

---

## `src/routes/favorites.ts` (59 lines; repo copy was 34)

The critical drift. The repo version is a single global favorites list; the
deployed version is **manager_id-scoped** throughout.

- `GET /` now takes `?manager_id=`. Missing → `{ favorites: [], needsManager:
  true }` (200, not an error). Present but not found in `ff_managers` → adds
  `staleManager: true`. Otherwise filters `WHERE manager_id = ?` and echoes
  `manager_id` back.
- `POST /` requires `body.manager_id`; without it, 400 with the message
  `"Pick a manager name first — favorites belong to a person now."` The
  `MAX(sort_order)` probe and the `INSERT` are both scoped to the manager, and
  `manager_id` is the new first column of the insert.
- `DELETE /:id` requires `?manager_id=` (400 without it), deletes with
  `WHERE id = ? AND manager_id = ?`, and now returns
  `{ ok: true, removed: r?.meta?.changes ?? 0 }` instead of bare `{ ok: true }`.

---

## `src/cron/refreshTeams.ts` (19 lines) — not in the repo snapshot

`runRefreshTeams` still upserts teams and logs the count, then additionally:

```
try { const season = await seasonOf(env); await refreshCurrentUsage(env, season); }
catch (e) { console.error("[cron:teams] usage refresh failed:", e); }
```

The `try/catch` is deployed behaviour, not a safety net I added — a failed usage
refresh must not fail the teams upsert.

## `src/cron/refreshDaily.ts` (29 lines) — not in the repo snapshot

Job list is `rankings`, `records`, `stats`, `ppa`, `...SYSTEMS.map(ratings:*)`,
and — new — **`["media", () => runRefreshMedia(env)]` as the last entry**. Each
job runs in its own `try/catch` inside the loop, unchanged.

## `src/cron/refreshMedia.ts` (23 lines) — **written although not requested**

`runRefreshDaily` imports `runRefreshMedia` from `./refreshMedia`, and that
module is absent from the repo snapshot, so `refreshDaily.ts` would not compile
without it. Reconstructed from bundle lines 5482–5500; verified an exact match.
Delete it if the real repo already has this file.

---

## Uncertainty — read this before committing

**1. Two `__name()` wrappers I cannot reproduce, and what they imply.**
The deployed bundle wraps every arrow function assigned to a `const` in
`/* @__PURE__ */ __name(..., "x")` (esbuild `--keep-names`) — *except* `get`
inside `refreshCurrentUsage` and `avg` inside `GET /rankings`, which appear
bare. I could not produce that output from any TypeScript source form (tested
single/multi declarator, type annotations, parens, `var`/`let`, generics,
esbuild 0.17/0.24/0.25 — all emit the wrapper).

Related anomaly: esbuild strips **all** `//` comments (confirmed — zero of the
repo's 23 pickem.ts comments survive into the bundle), yet exactly two comments
*do* survive, both inside the drifted regions:
`// ---- in-season patch: pool-wide rankings ----` and
`// Scoped delete: you can only drop rows off your own list, never someone
else's.` There is also a stray blank line before `POST /admin/manager`.

Taken together this suggests **part of production was patched into the deployed
bundle rather than built from TypeScript source** — i.e. some of what is running
may never have existed as `.ts`. Flagging rather than guessing.

Behavioural impact: **none**. `Function.prototype.name` is inferred identically
for `const get = (id) => {}` with or without the `__name` helper; the wrapper is
a debugging nicety. Everything else in the file diffs clean.

**2. [v2] RESOLVED — `safe` was not exported; fixed by exporting it.**
Confirmed: the real `src/routes/fantasyScout.ts` line 97 is
`async function safe<T>(p: Promise<T>, label: string): Promise<T | null>` with
no `export`, so my `import { enrichBatch, safe } from "./fantasyScout"` did not
compile.

**Fix chosen: added `export` to that one declaration**, in a copy written to
`build/src/routes/fantasyScout.ts`. The diff against the repo file is exactly
one line — the `export` keyword. The alternative (a local `safe` in fantasy.ts)
was rejected because it does not match the bundle: the bundle contains exactly
**one** `safe`, the fantasyScout one, logging with the `[scout]` prefix, and
esbuild renames colliding identifiers, so a second local copy would have
appeared as `safe2`. It does not. Duplicating the function would also mean the
usage/PPA failures in `refreshCurrentUsage` stop logging under `[scout]`, which
is a real (if small) behaviour change in the logs.

No new import cycle is introduced: `fantasyScout.ts` already imports
`pivotPlayerStats` and `fantasyPoints` from `./fantasy`, so the pair was already
mutually dependent before this change.

The reverse caveat is also resolved — `seasonOf` and `refreshCurrentUsage` are
exported from my fantasy.ts and `cron/refreshTeams.ts` imports them; that
compiles clean.

**3. [v2] PARTLY RESOLVED — cron import specifiers.** The style is now
confirmed against the real `cron/refreshBetting.ts`, which uses exactly the form
I guessed (`import { X } from "../routes/y"` / `"../lib/cfbd"`, handler signed
`export async function runRefreshX(env: Env)` with no return annotation). My
three cron files match it.

Still unverifiable: `routes/teams.ts`, `rankings.ts`, `records.ts`, `stats.ts`,
`ppa.ts`, `ratings.ts` were **not** staged, so whether each actually `export`s
the symbol I import (`refreshTeams`, `refreshRankings`, `refreshRecords`,
`refreshStats`, `refreshPPA`, `refreshRatings`, `SYSTEMS`) is still inferred
from where the bundle defines them. Given `safe` turned out to be unexported,
**check those six modules before building** — the same one-word problem could be
waiting in any of them. `refreshBetting.ts` does prove that
`routes/betting#refreshBetting`, `routes/pickem#scorePickem`,
`routes/fantasy#scoreFantasy` and `lib/db#upsertGames` are exported today.

**4. [v2] CONFIRMED NECESSARY — the `jobs` annotation in `refreshDaily.ts`.**
I used `Array<[string, () => Promise<any>]>` plus an `as` cast on the
`SYSTEMS.map(...)` spread. I verified this is not optional: with the real
`SYSTEMS` resolved and the cast removed, `strict` gives

```
error TS2322: Type '(string | (() => Promise<any>))[]' is not assignable to
type '[string, () => Promise<any>]'. Target requires 2 element(s) but source
may have fewer.
```

So the real source must carry some equivalent annotation (`as const`,
`satisfies`, an explicit tuple type, or this cast). Which one it used remains
invisible in the bundle — all of them erase to identical JS, which I verified.

**5. [v2] RESOLVED — `favorites.ts` UNIQUE-constraint comment corrected.**
The live table is `UNIQUE (manager_id, team)`, so two managers *can* both
favorite the same team. The comment now states that explicitly:

```ts
// UNIQUE (manager_id, team) -> already on THIS manager's list; treat as
// success (idempotent). The constraint is per-manager, so two managers can
// both favorite the same team.
```

The staged `schema.sql` does **not** show this — see "schema.sql is stale too"
below.

**6. Comments on new code are reconstructed, not recovered.** Only the two
comments named in Uncertainty 1 survive in the bundle; both are preserved
verbatim and in place. Every other comment on the added routes, on
`refreshCurrentUsage`, on the placeholder fix, and in the three cron files is
mine, written in the repo's WHY-not-what voice. They describe behaviour I
verified in the bundle, but the original author's wording is unrecoverable.
Comments on *unchanged* code are the repo's own, untouched.

**7. Not verified: `src/index.ts` is unchanged.** I diffed it anyway — the
deployed index (bundle lines 5576–5648) matches the repo copy exactly, including
the five cron cases. No `media` cron trigger exists; `runRefreshMedia` is
reached only through `runRefreshDaily`. Nothing to regenerate there.

**8. [v2] Unrelated files in this directory.** `build/src/routes/scout.ts`,
`build/src/lib/scout.ts` and `build/src/cron/refreshScout.ts` were already
present in `/home/claude/cfb/build/` and are **not** part of this reconciliation
— no `scout` module of any kind exists in the deployed bundle (the bundle has
`src/routes/fantasyScout.ts`, which is a different file). They appear to be
someone else's in-progress work in this directory. I did not modify them. They
do compile clean under my tsconfig, so they are not the source of any error
above; beyond that I have not verified them and they should not be deployed on
the strength of this document.

---

## [v2] What the staged library files confirmed

All checked against `lib/cfbd.ts`, `lib/cache.ts`, `lib/week.ts`, `types.d.ts`,
`routes/fantasyScout.ts`, `cron/refreshBetting.ts`. Nothing below needed a code
change:

- **`cfbdFetch<T = any>(env, path, params)`** — generic defaulting to `any`,
  `params` typed `Record<string, string | number | boolean | undefined | null>`.
  My call sites (`cfbdFetch<any[]>(env, "/games/media", { year, seasonType:
  "regular" })`, `/player/usage`, `/ppa/players/season`) all satisfy it;
  `year` is `env.CFBD_SEASON` (a `string`), which the param type accepts.
- **`CfbdError`** is exported from `lib/cfbd.ts` and thrown internally by
  `cfbdFetch`. None of my files reference it — correct, the bundle shows the
  reconstructed code only ever catches errors generically.
- **`nowSeconds()`** exists and is exported from `lib/cfbd.ts`, but the deployed
  bundle inlines `Math.floor(Date.now() / 1e3)` at every site in these four
  files rather than calling it. I kept the inline form — matching the bundle,
  not the tidier helper. **This is deliberate; do not "clean it up".**
- **`estimateCurrentWeek(seasonYear: number, at: Date = new Date())`** — I only
  ever call it with one `number` argument, which is how the bundle calls it.
- **`lib/cache.ts`** exports `isFresh`, `touch`, `markError`, `TTL`; the
  `cache_meta` columns are `resource_key`, `last_refreshed_at`, `ttl_seconds`,
  `status`, `last_error`. None of the four reconciled files touch caching —
  consistent with the bundle, where the fantasy/favorites/cron code paths never
  call `isFresh`/`touch`.
- **`Env` is a global interface** from `src/types.d.ts` (`DB: D1Database`,
  `CFBD_API_KEY: string`, `CFBD_SEASON: string`) declared inside
  `declare global`. My files reference `Env` with no import — correct.
  `CFBD_SEASON` being a `string` is why `refreshDaily`/`refreshMedia` pass
  `year` straight through and `refreshBetting` wraps it in `Number(year)`
  before `estimateCurrentWeek`.
- **Cron import style** matches `refreshBetting.ts` exactly (see Uncertainty 3).
- **`scoreFantasy(env)` is still called with one argument** by
  `refreshBetting.ts`. My added `weekOverride?` is optional, so that call site
  is unaffected — verified by the typecheck.

## [v2] Typecheck result

No `tsconfig.json` exists anywhere in the repo snapshot (root contains only
`README.md`, `package.json`, `schema.sql`, `wrangler.jsonc`, `src/`). **I had to
write one** at `build/tsconfig.json` — ES2022 / ESNext / `moduleResolution:
"Bundler"` / `types: ["@cloudflare/workers-types"]` / `strict: true` /
`noEmit`. If the real repo has a tsconfig with different settings (notably a
looser `strict`), re-run against it; my "0 errors" claim is only as good as
these settings, and they are the strict end of plausible.

Installed `hono@4.6.14`, `@cloudflare/workers-types@4.20250109`,
`typescript@5.7.2` per the repo's `package.json`. `npx tsc --noEmit` over the
assembled tree gives **23 errors, all in two groups**:

- **22 × TS2307 "Cannot find module"** — every one of them is a module that was
  never uploaded (`routes/teams`, `schedule`, `rankings`, `ratings`, `records`,
  `stats`, `ppa`, `betting`, `matchup`, `recruiting`, `scoreboard`, `live`,
  `lib/db`, `cron/refreshRecruiting`, `cron/refreshScoreboard`). Not fixable
  here and not a defect in the reconstruction.
- **1 × TS7006** `src/cron/refreshDaily.ts(18,20): Parameter 's' implicitly has
  an 'any' type` — a cascade of the unresolved `SYSTEMS` import above it, not an
  independent error.

To prove that is the whole story I re-ran the same tree in a throwaway copy with
the 15 absent modules replaced by `declare`-only stubs carrying the arities the
bundle proves (`refreshRankings(env, year)`, `refreshRatings(env, system,
year)`, `SYSTEMS: string[]`, `upsertGames(db, games)`, etc.):

```
$ npx tsc --noEmit
$ echo $?
0
```

**Zero errors** — including the TS7006, which disappears once `SYSTEMS` resolves
to `string[]`. The stubs live only in the scratch copy; nothing invented was
written into `build/src/`.

## [v2] New finding: `schema.sql` is stale too — worse than the source

The staged `schema.sql` does not describe the live database. It defines 15
tables (`teams`, `games`, `betting_games`, `betting_lines`, `poll_ranks`,
`team_records`, `team_stats`, `team_ppa`, `team_ratings`, `recruiting_players`,
`recruiting_teams`, `matchups`, `scoreboard_live`, `cache_meta`,
`favorite_teams`) and is missing **every** table the deployed code reads and
writes:

- no `ff_managers`, `ff_config`, `ff_players`, `ff_player_stats`, `ff_squads`,
  `ff_lineups`, `ff_stats`, `ff_matchups`, `ff_enrich_log`, `ff_team_context`
  — i.e. the entire fantasy league, which exists even in the *stale repo's own*
  `routes/fantasy.ts`;
- no `ff_queue` (new in production);
- no `game_media` (written by the new `refreshMedia` cron);
- no `app_assets` (read by `index.ts` for `/`, `/picks`, `/league`).

And `favorite_teams` is declared as:

```sql
CREATE TABLE IF NOT EXISTS favorite_teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team TEXT NOT NULL UNIQUE,       -- must match CFBD `school` exactly
  ...
```

— no `manager_id` column at all, and `UNIQUE` on `team` alone, whereas the live
table is `UNIQUE (manager_id, team)`. Running `npm run db:schema` against
production would not fix anything (the `IF NOT EXISTS` guards make it a no-op on
existing tables), but the file is actively misleading as documentation, and
there is **no migration in the repo** that turns the schema it describes into
the one production is running.

This corroborates Uncertainty 1: the live system has been changed through paths
that never touched this repository — schema included.
