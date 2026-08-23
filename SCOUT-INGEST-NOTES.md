# Scouting Report — ingestion notes

Covers `src/lib/scout.ts` (ingestion + rollup) and `src/cron/refreshScout.ts`
(scheduled entry points).

> **Revision 2.** `lib/cfbd.ts`, `lib/cache.ts`, `lib/week.ts`, `types.d.ts`,
> `routes/fantasyScout.ts`, `cron/refreshBetting.ts` and `schema.sql` were
> staged after the first pass, and the live `team_ratings` shape was checked
> against the database. Everything in the original uncertainty list has been
> re-checked against them: **eleven items are now resolved**, one produced a
> real code change (SP+ defence), and the rest stay on the checklist in §4.

**This has still never run against live CFBD.** No API token, and the 2026
season hasn't started. What *has* been verified, and how:

| | |
|---|---|
| Typecheck | `tsc 5.9.3` + `hono 4.13.3` + `@cloudflare/workers-types`, repo `tsconfig.json`, `strict: true` — **0 errors** in `lib/scout.ts` and `cron/refreshScout.ts` |
| SQL | every statement executed against real SQLite loaded with the real `schema.sql` **and** `scout-schema.sql` |
| Behaviour | ingestion, resumability, error triage, schedule strength and the rollup driven end-to-end through the **real `lib/cfbd.ts`** against a D1 shim and a mocked CFBD |
| Scoring | scout `fpts` equals fantasy `fpts` — same imported function, checked on five players |

What that does *not* cover is the only thing that matters at 3am: whether CFBD
returns the JSON shapes assumed. §4 is the checklist for that.

---

## 1. Cron cadence

Three schedules. Add to `wrangler.jsonc` `triggers.crons` and dispatch on
`event.cron` in `src/index.ts`'s existing `scheduled()` switch.

| Cron | Handler | What it does |
|---|---|---|
| `0 2-12 * * TUE` | `runRefreshScoutRosters` | Rosters, conference, AP rank, recruiting stars |
| `20 13 * * TUE` | `runRefreshScoutSchedule` | Schedule strength (zero CFBD calls) |
| `*/15 5-15 * * SUN,MON` | `runRefreshScoutWeek` | Box scores → usage/PPA → season rollup |

```jsonc
"triggers": {
  "crons": [
    // ...existing five...
    "0 2-12 * * TUE",          // scout: rosters (hourly across one morning)
    "20 13 * * TUE",           // scout: schedule strength
    "*/15 5-15 * * SUN,MON"    // scout: weekly ingest driver
  ]
}
```

```ts
case "0 2-12 * * TUE":       ctx.waitUntil(runRefreshScoutRosters(env)); break;
case "20 13 * * TUE":        ctx.waitUntil(runRefreshScoutSchedule(env)); break;
case "*/15 5-15 * * SUN,MON": ctx.waitUntil(runRefreshScoutWeek(env)); break;
```

### Why the roster job is hourly-across-one-morning, not weekly

This is the part that is easy to "simplify" into being broken. There are 138
teams and `/roster` is per-team, so the job does `ROSTER_TEAMS_PER_RUN = 20`
per firing and needs **7 firings** to get round the country, plus 5 more for
the recruiting classes. A once-a-week cron would do 20 teams a week and never
complete a cycle before the scopes aged out again. Eleven Tuesday firings give
220 team-slots — a full cycle, cold start included, inside one morning.

The rosters themselves only re-ingest every 30 days (`STALE_SEC.roster`). The
one column that moves weekly is `poll_rank`, and `syncPollRanks()` refreshes
that from the local `poll_ranks` table on **every** firing at zero CFBD cost.
So on three Tuesdays out of four all eleven firings are near-no-ops.

### Why the week driver is every-15-minutes

Each firing does exactly **one bounded phase** and returns — never a loop to
completion. A week needs ~5 firings to fully land (2-3 ingest passes, then
usage, then PPA, then the rollup). At `*/15` that's a bit over an hour of wall
clock, all of it while nobody is looking. Firings with nothing left to do exit
after two small D1 reads and **make no CFBD call at all**, so the 88 firings a
weekend costs essentially nothing.

The `5-15 UTC` window is midnight-to-11am US Eastern on Sunday and Monday —
starting after the last Saturday night game goes final and running through the
Monday-night game the following morning.

### Cron-trigger cap

The README already warns that some plans cap cron triggers below 5 per Worker;
this takes the total to 8. If `wrangler deploy` complains, fold the two Tuesday
jobs into the existing `0 8 * * TUE` teams cron and branch on the hour inside
`scheduled()`. **Keep the week driver on its own frequent schedule** — the
resumability design depends on being called back often.

---

## 2. CFBD calls per week

Every fetch is a bulk (whole-country) endpoint except `/roster`.

| Job | Endpoint | Calls | Notes |
|---|---|---|---|
| Week box scores | `/games/players?year=&week=` | **2-3** | 1 per resumed pass; ~2,000-2,500 rows / 1,200 per run |
| Usage snapshot | `/player/usage?year=` | **1** | national, once per week scope |
| PPA snapshot | `/ppa/players/season?year=` | **1** | national, once per week scope |
| Season rollup | — | 0 | pure D1 |
| Schedule strength | — | 0 | joins local `games` × `team_ratings` (`json_extract`, `system='sp'`) |
| Rosters (steady state) | — | 0 | 30-day scopes; team list cached in the log row |

**≈ 4-5 CFBD calls per game week**, or ~20/month in season.

Monthly roster cycle, once every 30 days: 1 × `/teams/fbs` + 138 × `/roster` +
5 × `/recruiting/players` = **144 calls**.

**Total ≈ 165 CFBD calls/month.** Against the README's ~21,800/month worst case
on a 75,000-call Tier 3 plan, the whole scouting feature is about **0.2% of the
budget** — well under 1% even if every estimate here is off by 3x.

The reason it is that cheap is one decision: `/games/players` returns every
player line for every game in a week in a single call. The per-team alternative
(`/games/players?team=`) would be ~65 calls for identical data.

### Where the calls could leak, and what stops them

- **A week still in progress.** A `week` scope logged `ok` is never re-fetched,
  so `refreshScoutWeek` refuses to mark one done while any game in it is
  unfinished. Left alone, the driver would then hand it the same live week 44
  times on a Sunday. So the driver only offers weeks with zero incomplete
  games — the gate is in `scoutStep`, not in the lib.
- **A week that never completes** (cancellation, a stale `games` row). After 3
  days past the week's last kickoff the driver passes `force: true` and closes
  it out with whatever CFBD has.
- **A failed D1 chunk.** `writeChunked` counts failures and the caller refuses
  to mark a scope `ok` when any chunk failed, so those rows get retried instead
  of being silently lost behind a "done" flag.
- **A scope CFBD permanently 404s.** Triaged via `CfbdError.status` and
  abandoned after 3 permanent failures, so it stops consuming quota *and* stops
  blocking later scopes. A 429/5xx is retried and costs the scope nothing.
  See §4c.

---

## 3. How many runs a full backfill takes

| Scenario | Firings | Wall clock on the suggested crons |
|---|---|---|
| One week of box scores | 2-3 | 30-45 min |
| One week, end to end (box scores + usage + PPA + rollup) | ~5 | ~75 min |
| Cold roster load, 138 teams | 7 | one Tuesday morning |
| Recruiting, 5 classes | 5 | same Tuesday morning |
| Schedule strength, ~14 weeks | 3 passes, 1 firing | one firing (it loops 3x internally, no CFBD cost) |
| **Full 14-week season from empty** | **~33** | ~8¼ h at `*/15`, or 9 calls to `runScoutBackfill({maxSteps:4})` |

`runScoutBackfill(env, { maxSteps })` runs several bounded phases per
invocation for hand-driven catch-up; it is still capped (default 4, hard max
12) rather than looping to completion, because the CPU limit is real. Wire it
to an admin route if you want a button. `scoutStatus(env)` reports what has
landed and what hasn't.

**Recommended first-deploy order** (mirrors the README's existing list):

1. Apply `scout-schema.sql`.
2. Let the existing daily cron run first — the scout jobs read `poll_ranks`,
   `games` and `team_ratings` from D1 and are degraded without them.
3. Trigger `0 2-12 * * TUE` **seven or more times** for the rosters. Nothing
   else works until `scout_players` is populated: `refreshScoutWeek` stores
   week rows only for known players and bails with a clear log line otherwise.
4. Trigger `20 13 * * TUE` once for schedule strength.
5. Trigger `*/15 5-15 * * SUN,MON` repeatedly to walk the played weeks.

The week driver is self-healing on a cold start — if `scout_players` is empty
it takes a bounded roster batch itself rather than idling — but that path is
slower than just triggering the roster cron.

---

## 4. Assumptions

### 4a. Resolved since revision 1 — no longer assumptions

Recorded because each one was a live risk in the first pass, and because the
evidence is worth keeping if any of it is ever revisited.

1. **`cfbdFetch` signature — CONFIRMED, my inference was right.**
   `cfbdFetch<T = any>(env, path, params: Record<string, string|number|boolean|undefined|null> = {}): Promise<T>`,
   throwing on non-2xx. It compiles unchanged.
2. **`CfbdError` — NEW, and now used.** `lib/cfbd.ts` also exports a
   `CfbdError` with `.status` and `.path`. Revision 1 treated every failure
   identically; it now triages. See 4c below — this was a real improvement,
   not a cosmetic one.
3. **`nowSeconds()` — NEW.** `lib/cfbd.ts` exports it, so `scout.ts`'s local
   clock helper is now an alias of it rather than a second copy.
4. **`estimateCurrentWeek(seasonYear, at?)` — CONFIRMED.** Note it **caps at
   week 15**, which is why the driver's `upTo` never exceeds 15.
5. **`Env` is a global interface** (`src/types.d.ts` uses
   `declare global`). Not imported anywhere in my files — correct as written.
6. **`team_ratings` — RESOLVED, and it forced a code change.** The real table
   is `(season, system, team, conference, rating, ranking, detail_json,
   updated_at)`. There is **no defensive column**, `rating`/`ranking` are
   *overall* SP+, and `system` is lowercase `'sp'`. Revision 1's
   `PRAGMA table_info` probing would have found no defence column and written
   the entire schedule with NULL ratings. All ~40 lines of probing are deleted;
   `loadDefensiveSp()` now uses
   `json_extract(detail_json, '$.defense.rating' / '$.defense.ranking')`
   filtered on `system = 'sp'`, verified running against the real schema.
7. **`games.season_type` — CONFIRMED**, `TEXT NOT NULL`. The conditional
   probing is gone; the filter is unconditional. See 4c on postseason.
8. **`/games/players` rushing `CAR` — CONFIRMED.** `fantasyScout.ts`'s
   `carriesByPlayer()` reads exactly `rushing` → `CAR` → `athletes[].stat`.
   Revision 1 flagged this as a guess; it isn't.
9. **Opponent from the sibling entry in `g.teams` — CONFIRMED.**
   `fantasyScout.ts`'s `buildGameLogs()` derives the opponent identically
   (`teams.find(t => t.team !== team)`).
10. **`/player/usage` and `/ppa/players/season` shapes — CONFIRMED.**
    `fantasyScout.ts`'s `enrichTeam()` reads `u.usage?.overall/pass/rush` and
    `a.averagePPA?.all` / `a.totalPPA?.all` off these exact endpoints. My
    accessors match, and the defensive fallbacks are now belt-and-braces.
11. **`cache_meta` — deliberately still not used.** Now that `lib/cache.ts` is
    visible, the reason is clearer, not weaker: `isFresh`/`touch` key off a
    flat `resource_key` with a TTL, which models "is this resource stale?" —
    not "which of 138 scopes have completed?". `scout_ingest_log` is the right
    shape for resumable work. Surfacing scout state in `/api/cache-status`
    would be additive.

### 4b. Still to verify — the checklist

Everything below is still inference. Ordered by blast radius.

12. **`/teams/fbs?year=`** returns `school` and `conference`. `school` is
    corroborated (team names join this way throughout); **`conference` on this
    endpoint is not**. Falls back to `t.team` for the name. If `conference` is
    absent, `scout_players.conference` is NULL and
    `/api/scout/hot?scope=conference` returns nothing — visible, not silent.
13. **`$.defense.rating` and `$.defense.ranking` inside
    `team_ratings.detail_json`.** Strongly corroborated but not directly
    observed: the live sample was truncated mid-object, and the mirror-image
    `$.offense` sub-object is confirmed to carry `rating` and `ranking`
    (`fantasyScout.ts` reads `s.offense?.rating` / `s.offense?.ranking` off
    the same `/ratings/sp` payload). If the shape differs, every value comes
    back NULL, and `loadDefensiveSp()` logs **once, loudly**, distinguishing
    "no SP+ rows at all — has the daily ratings cron run?" from "N rows found
    but `$.defense.rating` was NULL on every one". Check that line after the
    first schedule run.
14. **`/recruiting/players?year=` national form, and the `classification`
    param.** The least certain endpoint here. `fantasyScout.ts` calls this
    endpoint the *other* way — `{ team }` with **no year** — so neither the
    year-only form nor `classification: "HighSchool"` is corroborated. If the
    national form is rejected, the class is marked failed, abandoned after 3
    permanent failures, and the pipeline continues without stars; the fallback
    is to call it per-team as `fantasyScout.ts` does, at 138 calls instead of 1.
15. **`recruiting.athleteId`** is now the **primary** join key (revision 1 used
    fuzzy name matching). `fantasyScout.ts` keys on `rc.athleteId` and skips
    records without one, which is good evidence it exists — but **how often
    CFBD populates it is unknown**. Records without it fall back to normalised
    name + position, unambiguous matches only. The per-class log line reports
    the split (`N by athleteId, M by name, K ambiguous`) precisely so this is
    measurable on the first run.
16. **`/roster?team=&year=`** field names `id`, `firstName`, `lastName`,
    `position`, `jersey` are corroborated by `refreshFantasyPool`.
    **`year`, `height`, `weight` are not** — they fill `class_year`, `height`,
    `weight`, all cosmetic. If `year` is an integer eligibility year rather
    than `"SO"`, `class_year` reads as e.g. `"2"`.
17. **`seasonType: "regular"` on `/games/players`.** Corroborated by
    `refreshMedia.ts` using it on `/games/media` and by `games.season_type`
    holding that literal, but not verified on this endpoint. If rejected, the
    call fails, is triaged as permanent, and after 3 attempts the week is
    abandoned rather than wedging the pipeline — check the logs.
18. **The bulk `/roster?year=` form is untested** and remains the first
    optimisation to try if quota ever matters: it would collapse 138 calls
    into 1. Not used because the payload size is unknown and a Worker OOM
    leaves no partial result, whereas per-team resumes cleanly.

### 4c. Behaviour changes in revision 2

19. **CFBD failures are now triaged by status**, using `CfbdError.status`:
    - **404** (and other 4xx) — permanent. Counts against the scope's attempt
      budget; after `MAX_ATTEMPTS = 3` the scope is **abandoned** and stops
      being offered.
    - **429 / 5xx / network** — retryable. Logged, retried next firing, and
      explicitly **does not consume an attempt**: a bad afternoon at CFBD must
      not burn a scope's budget.
    Abandonment matters because the driver always picks the *earliest*
    unfinished week — without it, one dead week would wedge every later week
    behind it for the rest of the season. The same guard applies to rosters,
    recruiting classes, and usage/PPA (where a permanently dead usage endpoint
    would otherwise mean the season rollup **never runs at all**, since it only
    runs once usage/PPA report complete). Verified end-to-end: 429 → attempts
    0, 503 → attempts 0, then 404 ×3 → abandoned.
20. **Postseason is excluded** (`season_type = 'regular'`) from both schedule
    strength and the week driver. Bowl and playoff games restart week
    numbering at 1, which would collide with regular-season weeks on
    `scout_schedule_strength(season, team, week)` **and** on
    `scout_week_stats(season, week, player_id)`, silently overwriting them.
    If bowls are ever wanted, the one-line change is to store postseason at
    `week + 100`; the read API would then subtract it for display.
21. **SP+ defensive sign convention, for whoever builds the UI:** SP+ defensive
    rating is points-allowed-style, so **lower is a better defence**. `-14.2`
    is elite, `+9.7` is a sieve, rank 1 is the most negative. A **high**
    `opp_def_sp` is a **soft** opponent and therefore a **good** matchup — do
    not sort it descending as "hardest first". CFBD's own `$.defense.ranking`
    is used when present; when it's NULL but the rating isn't, the rank is
    computed from the ratings we did get, so the two can never disagree.

### 4d. Semantics — deliberate choices you might disagree with

22. **`scout_week_stats.usage` and `.ppa` hold season-to-date SNAPSHOTS**, not
    per-week values. The brief specified `/player/usage` and
    `/ppa/players/season`, both season-to-date; the columns are per-week. Each
    week's row gets the season figure as it stood that week. So `usage_avg` /
    `ppa_avg` are right, but `usage_trend` (last3 vs prior3) is **smoothed** —
    it lags a real usage spike by a week or two and won't show it the week it
    happens. `/ppa/players/games?year=&week=` would give genuinely per-week PPA
    for one extra call per week. CFBD has **no** per-week usage endpoint, so
    usage is stuck with the snapshot either way.
23. **`buy_sell` = efficiency percentile − production percentile, within
    position**, mid-rank, ×100 → signed, −100..+100 (positive = buy).
    Production is `ppg`; efficiency is `ppa_avg` when ≥ half the position group
    has it, else points-per-unit-usage. **The fallback is weak**: when usage
    barely varies across a group it is rank-preserving with `ppg`, so
    `buy_sell` comes out ≈ 0 for everyone (verified in a unit test). Treat
    `buy_sell` as meaningless until the PPA job has run once. Players with
    < 2 games and groups smaller than 3 are excluded (they come out NULL).
24. **Scout `boom` will NOT agree with fantasy `boom`** — unlike `fpts`, which
    is guaranteed to agree by sharing one function. `fantasyScout.ts` uses a
    **flat 20** for every position; `scout-schema.sql` explicitly specifies
    "games above **the position's** boom threshold", so scout uses
    `QB 24 / RB,FB 18 / WR 18 / TE 12`, default 15. Those numbers are a guess
    at roughly the 85th percentile of a starter's week — **nothing measured**.
    Worth an explicit decision: re-derive them from `scout_week_stats` after a
    few weeks, or drop to flat 20 to match fantasy.
25. **"last 3" means the player's three most recent GAMES PLAYED**, not
    calendar weeks — correct across a bye, but two players' windows can cover
    different weeks. `trend` and `usage_trend` are **NULL, not 0**, for a
    player without a full prior window; the UI should render that as "—", not
    as a flat trend. (Verified: 2-game players come back NULL.)
26. **`scout_week_stats` only stores players already in `scout_players`** —
    FBS skill players (`QB, RB, FB, WR, TE`, matching fantasy's `DRAFTABLE`).
    Keeps the table at ~2,000 rows/week instead of ~6,000 and guarantees every
    row joins. Verified: a defensive lineman with a fumble is dropped.
    Side effect: **a mid-season transfer records no stats until the next
    monthly roster cycle picks him up.** If that bites, drop
    `STALE_SEC.roster` to 7 days and add Tuesday firings.
27. **`fantasyPoints` is imported from `routes/fantasy.ts`, never copied** —
    that is the only real guarantee scout and fantasy agree. If the
    `lib → routes` import direction becomes a problem, move it to
    `src/lib/scoring.ts` and have both import from there. **Do not copy it.**
28. **`scout_ingest_log.job` takes a sixth value, `'rollup'`**, beyond the five
    in the schema comment. No CHECK constraint, so this is additive — but the
    comment is out of date. `detail` is now always JSON for machine-read
    scopes (cursor/attempts/status), free text only for human-read ones.

### 4e. Not verified at all

29. **CPU-time headroom.** `WEEK_ROWS_PER_RUN = 1200`,
    `SEASON_ROWS_PER_RUN` / `ROLLUP_ROWS_PER_RUN = 1500`,
    `ROSTER_TEAMS_PER_RUN = 20` are engineering guesses, not measurements.
    They are single constants at the top of `scout.ts` so they can be halved
    after real timings; the only cost of halving is more firings, because
    every job resumes.
30. **Row-count estimates** (~2,000-2,500 week rows, ~4,800 `scout_players`)
    come from 138 teams × ~35 rostered skill players and 65 games × 2 × ~18
    players with a stat line. Nothing checked against real data.
