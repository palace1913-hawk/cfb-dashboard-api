# Deploying the Scouting Report

Four steps. Step 0 is not optional — skipping it rolls production backwards.

---

## 0. Reconcile the drift first

Your repo is **behind** production (see `PRODUCTION-DRIFT.md`). Deploying it as
it stands would break favorites for everyone: the repo's `favorites.ts` has no
`manager_id` awareness, so it would merge every person's favorites into one
shared list and let anyone delete anyone's teams.

`reconciled/` holds those files rebuilt from the **deployed** bundle. Each one
was verified by transpiling it back through esbuild and diffing token-for-token
against the deployed code — `favorites.ts`, `refreshTeams.ts`, `refreshDaily.ts`
and `refreshMedia.ts` are exact matches; `fantasy.ts` matches except two
cosmetic `__name()` wrappers.

They are in a separate folder rather than written over your `src/` on purpose:
this is machine-reconstructed source replacing files you wrote, and you should
look at it before you trust it.

```
cd cfb-dashboard-api
git diff --no-index src/routes/favorites.ts reconciled/src/routes/favorites.ts
git diff --no-index src/routes/fantasy.ts   reconciled/src/routes/fantasy.ts
```

When you're satisfied:

```
xcopy /E /Y reconciled\src src\
copy /Y reconciled\wrangler.jsonc wrangler.jsonc
```

What's in there and why:

| File | Why |
|---|---|
| `src/routes/favorites.ts` | manager_id scoping — **the one that breaks things if skipped** |
| `src/routes/fantasy.ts` | 5 routes missing from your repo, plus the scoring-scope change and the SQL placeholder fix |
| `src/routes/fantasyScout.ts` | one word: `safe()` is now exported, because `fantasy.ts` imports it |
| `src/cron/refreshDaily.ts` | adds the `media` job |
| `src/cron/refreshTeams.ts` | calls `refreshCurrentUsage` |
| `src/cron/refreshMedia.ts` | absent from your repo entirely; `refreshDaily` imports it |
| `src/index.ts` | mounts `/scout` and `/api/scout`, dispatches the three new crons |
| `wrangler.jsonc` | the three new cron triggers |

**One thing I could not resolve.** The deployed bundle carries two source
comments and a stray blank line that esbuild would have stripped, and two
functions lack the `__name()` wrapper every other one has. No TypeScript source
produces that. It looks like part of production was patched into the bundle
directly rather than built from this repo — so the deployed code may include
changes that never existed as `.ts` anywhere. Your `schema.sql` corroborates it:
it's missing every `ff_*` table, `ff_queue`, `game_media` and `app_assets`, and
its `favorite_teams` has no `manager_id`. Worth knowing before you trust any
part of this repo as the source of truth.

---

## 1. Create the scouting tables — ALREADY DONE

Run against your live D1 on 2026-08-22. All 7 tables and 8 indexes exist:

```
scout_players  scout_week_stats  scout_season_stats  scout_schedule_strength
scout_watchlist  scout_notes  scout_ingest_log
```

Verified afterwards that nothing existing moved: 2 managers, 3 pick'em players,
16 favorites, 266 teams, all unchanged. The migration is additive and the file
is idempotent (`IF NOT EXISTS` throughout), so re-running it is harmless if you
ever rebuild the database.

## 2. Deploy the worker

```
npm run deploy
```

If wrangler rejects the cron count (this takes you from 5 triggers to 8), fold
the two Tuesday scout jobs into the existing `0 8 * * TUE` teams cron and branch
on the hour inside `scheduled()`. **Leave the `*/15` week driver on its own
schedule** — the resumable ingestion depends on being called back often.

## 3. Push the pages

```
node scripts/push-assets.mjs --run
```

Backs up every live page first, writes `web/scout.html` and the sign-in block
into `app_assets`, and re-injects sign-in into the three pages that live only in
D1. Safe to re-run — injection is guarded on a sentinel.

Then open `https://cfb.perpetual8.app/scout`.

---

## What you'll see, and when

| | |
|---|---|
| **Right now** | The page runs off sample data and says so in an orange banner. Layout is real, players are fake. |
| **After deploy, before Sep 5** | Blue banner: preseason. Watchlist works — you can build it now. |
| **After week 1** | This Week's Best fills in. Player game logs start. |
| **Around week 4** | Hot/Not fills in — it compares the last 3 weeks against the 3 before, so it needs 6 weeks of results to be fully meaningful, and partial results before that. |

The first `*/15` Sunday run does box scores, then usage/PPA, then the rollup —
a bit over an hour of wall clock, resuming each firing. That's by design, not a
stall.

---

## Before you trust the first week's numbers

Seven CFBD response shapes were inferred from existing code, never observed
against the live API (the season hasn't started, so there was nothing to test).
The full list is in `SCOUT-INGEST-NOTES.md` §4b. The two most likely to bite:

1. **Rushing attempts.** The code reads `CAR` for carries. If CFBD returns
   `ATT`, carries stay silently zero — production still scores correctly off
   yards and TDs, but usage looks wrong.
2. **`$.defense` inside SP+ `detail_json`.** Schedule strength depends on it.
   If it comes back empty the job logs loudly rather than writing nulls
   silently — check the logs after the first Tuesday run.

`npx wrangler tail` during the first Sunday run is the cheapest way to catch
both.

## Two things I'd change once you have real data

- **`GET /hot?scope=all`** is the weakest query: filters live on `scout_players`
  and the sort column on `scout_season_stats`, so only one can use an index. The
  page defaults to a conference scope to avoid it. The real fix is denormalising
  `conference` and `position` into `scout_season_stats` during rollup — cheap,
  but not worth doing blind before there's a week of data to measure against.
- **`boom` disagrees between the two features.** Fantasy uses a flat 20 points
  for every position; scouting uses a per-position threshold, which is more
  honest for a tight end. `fpts` is guaranteed to agree — both call the same
  function — but `boom` will not. Pick one if it bothers you.
