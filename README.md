# cfb-dashboard-api

A Cloudflare Worker that proxies and caches the [CollegeFootballData.com (CFBD)](https://collegefootballdata.com) API v2 into a D1 database, so the companion `cfb_dashboard.html` frontend never touches CFBD (or its API key) directly. Built as a companion to `college_football_tracker.html` — that file is untouched.

## Why a backend at all

CFBD's terms of service say not to embed the API key in client-side code. This Worker holds the key as a secret and is the only thing that ever calls CFBD; the frontend calls this Worker's own endpoints instead.

## Architecture

- **D1 database** `cfb-dashboard-db` (already created, `database_id` is filled into `wrangler.jsonc`) — 13 data tables mirroring CFBD's shapes (teams, games, betting, rankings, records, stats, PPA, ratings, recruiting, matchups) plus `cache_meta` (drives cache-aside freshness) and `favorite_teams` (durable pinned teams — the one real upgrade over the old tracker's in-memory-only "added teams").
- **Cache-aside on every route** except `/api/scoreboard` and `/api/live/:gameId`: check `cache_meta`, serve D1 if fresh, else call CFBD, upsert D1, serve. A CFBD failure serves stale D1 data instead of erroring.
- **`/api/scoreboard` is D1-only** — never triggers a CFBD call from a user request. Only the 1-minute cron writes to it, so a burst of page loads/open tabs can never fan out into extra CFBD calls.
- **`/api/live/:gameId`** is a direct passthrough with a soft 20s in-memory throttle, not D1-cached (changes too fast for caching to help).

## Routes

| Route | Notes |
|---|---|
| `GET /api/teams` | Full FBS+FCS catalog |
| `GET /api/team/:id` | Single team |
| `GET /api/schedule/:team?year=` | |
| `GET /api/rankings?year=&week=&poll=` | Defaults to the latest week available; `poll` defaults to `"AP Top 25"` |
| `GET /api/ratings/:system?year=` | `system` = `sp` \| `elo` \| `fpi` \| `srs` |
| `GET /api/records/:team?year=` | |
| `GET /api/stats/:team?year=` | Returns `{ stats: { statName: value, ... } }` |
| `GET /api/ppa/:team?year=` | |
| `GET /api/betting?year=&week=&team=` | |
| `GET /api/matchup?team1=&team2=` | Head-to-head history, live from CFBD |
| `GET /api/recruiting/teams?year=` | |
| `GET /api/recruiting/players?year=&team=&position=` | |
| `GET /api/scoreboard?season=&week=` | D1-only, see above |
| `GET /api/live/:gameId` | Direct passthrough |
| `GET/POST/DELETE /api/favorites` | Durable favorites list |
| `GET /api/cache-status` | Debug: see every resource's cache freshness |

**Not built in v1:** player-level stat leaders. CFBD's player-stats endpoint path/shape wasn't pinned down with confidence during research (conflicting schema names across repeated lookups). Rather than guess wrong, verify directly against `https://api.collegefootballdata.com/api-docs.json` (search for `/player`) before adding this.

## Cron schedule + budget

```
0 8 * * 2                        weekly: teams catalog
0 9 * * 2                        weekly: recruiting (teams + favorites' players)
0 5 * * *                        daily: rankings + records + stats + ppa + all 4 ratings (8 calls)
0 */3 * * *                      every 3h: betting lines
* 17-23,0-6 * * 3,4,5,6,0        every 1 min, Wed-Sun ~noon-2am ET: scoreboard (skips the CFBD call if nothing's within +/-4h)
```

Worst-case math (no skip logic applied): ~21,800 calls/month. On a CFBD **Tier 3** plan (75,000 calls/month — includes live scoreboard, live play-by-play, and GraphQL) that's about 29% of budget, which leaves comfortable headroom for cache-miss traffic and manual refreshes. The scoreboard cron's skip logic (no CFBD call when nothing's within ±4h) pulls the real number well below the worst case in practice.

**If `wrangler deploy` complains about too many cron triggers** (some Cloudflare plans cap this lower than 5 per Worker), consolidate schedules into fewer cron expressions and add day/hour branching inside `scheduled()` in `src/index.ts` — it already dispatches on `event.cron`, so this is a small change, not a redesign.

## Deploying

```bash
npm install
npx wrangler login          # if not already authenticated
npx wrangler secret put CFBD_API_KEY   # paste your CFBD key when prompted — never goes in source
npx wrangler deploy
```

After deploying, the tables are still empty until the crons fire naturally (or you trigger them manually — the Cloudflare dashboard's Worker page has a "Trigger Cron" button per schedule, or run `wrangler dev --test-scheduled` locally). Worth doing once right after deploy so `cfb_dashboard.html` isn't staring at empty tables:

1. Trigger `0 8 * * 2` (teams) first — other refreshes don't strictly depend on it, but it's the most foundational.
2. Trigger `0 5 * * *` (daily bundle) — populates rankings/records/stats/ppa/ratings.
3. Trigger `0 */3 * * *` (betting).
4. Trigger `0 9 * * 2` (recruiting).
5. Trigger the scoreboard cron only if it's actually a game day — otherwise it'll correctly skip (see the skip-logic note above) and `scoreboard_live` will just stay empty until one is.

Then update `cfb_dashboard.html`'s `API_BASE` constant to your deployed `*.workers.dev` URL (or custom domain).

## Local dev

`npx wrangler dev` runs against the same live D1 database (no separate local/remote split configured here) — be aware writes from local dev testing land in the real cache tables. `CFBD_API_KEY` still needs to be available locally; `wrangler dev` picks up secrets set via `wrangler secret put` for remote dev, or use a `.dev.vars` file (gitignored) with `CFBD_API_KEY=...` for fully local runs.
