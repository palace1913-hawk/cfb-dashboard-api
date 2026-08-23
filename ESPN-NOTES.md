# ESPN layer — ingestion notes

Covers `src/lib/espn.ts` (ingestion + matching + the injury ledger) and
`src/cron/refreshEspn.ts` (scheduled entry points). Tables: `espn-schema.sql`.

> **The headline caveat, before anything else:** every player's `injuries[]`
> array in the ESPN roster feed is **currently empty**, league-wide, and it is
> **unproven** that it populates once games start. §6 says plainly how we will
> know in September and what happens if it does not. Do not present injury
> history as a working feature to anybody until §6 has been checked off.

**This has never run against live ESPN.** The endpoints were tested by hand on
2026-08-23; the code that consumes them has not been. What *is* verified:

| | |
|---|---|
| Typecheck | `npx tsc --noEmit -p tsconfig.repo.json` — **0 errors** |
| Tests | `npx tsx --test tests/*.test.ts` — **108 pass, 0 fail** (73 pre-existing + 35 new) |
| Pure core | name normalisation, ambiguity rejection, status vocabulary and the whole injury differ are covered in `tests/espn.test.ts` |
| Live shapes | **not verified from this machine** — the sandbox proxy denies `site.api.espn.com` (403 on CONNECT), so the parsers are written against the shapes described in the brief and defended per §5 |

---

## 1. Endpoints used

Two. Both `GET`, both unauthenticated, both undocumented.

| Purpose | URL |
|---|---|
| Roster (players, headshots, `injuries[]`, `status`) | `https://site.api.espn.com/apis/site/v2/sports/football/college-football/teams/{teamId}/roster` |
| News | `https://site.api.espn.com/apis/site/v2/sports/football/college-football/news` |

`{teamId}` is **`teams.id` from the local D1**. CFBD and ESPN share team ids —
verified: Alabama 333, Texas 251, Georgia 61, Ohio State 194, Oregon 2483,
Boise State 68. There is no mapping table and none is needed. The team list
comes from `SELECT id, school FROM teams WHERE classification = 'fbs'`, so the
job costs **zero** extra calls to discover who to fetch.

### The endpoint deliberately NOT used

`.../college-football/injuries` — **abandoned**. Every entry it returns is
dated 2020–2022. It looks exactly like the right endpoint and it is a trap: it
would fill the scouting page with confident, four-year-old, wrong information.
The roster endpoint's per-athlete `injuries[]` is the live source. There is a
comment saying so at the top of `espn.ts`; please leave it there.

### Response shapes the code expects

Roster — **athletes are grouped, not flat**:

```jsonc
{ "athletes": [ { "position": "offense", "items": [ {athlete}, ... ] },
                { "position": "defense", "items": [ ... ] } ],
  "team": { "id": "333", "displayName": "Alabama Crimson Tide" } }
```

Reading `payload.athletes` as a list of players yields three "players" named
`undefined`. `extractRosterAthletes()` unwraps the grouping and also tolerates
a flat array and an `{athletes:{items:[]}}` object, because tolerating a shape
ESPN *might* switch to costs four lines.

Per athlete, the fields used: `id`, `fullName`/`displayName`, `jersey`,
`position.abbreviation`, `headshot.href`, `injuries[]`, `status`.

News — `{ articles: [ { id, headline, description, published, type,
links.web.href, images[], categories[] } ] }`. Team and athlete associations
come out of `categories`, reading both `teamId`/`team.id` and
`athleteId`/`athlete.id` because ESPN uses both spellings.

---

## 2. Batching maths

A Worker invocation has a hard subrequest and CPU ceiling. ~138 roster calls
cannot happen in one. The shape is identical to `refreshScoutRosters`: bounded
batch, progress in `espn_ingest_log`, resume next firing.

| Knob | Value | Where |
|---|---|---|
| Teams per roster run | **20** | `ROSTER_TEAMS_PER_RUN` |
| Roster scope freshness | **8 h** | `STALE_SEC.roster` |
| Teams per link run | **40** | `LINK_TEAMS_PER_RUN` |
| News freshness | **50 min** | `STALE_SEC.news` |
| D1 write slice | **50** | `D1_CHUNK`, matching the rest of the codebase |
| Ids per `IN (...)` | **100** | `ID_BATCH` (SQLite's cap is ~999) |

**A full sweep = ceil(138 / 20) = 7 firings.** At the suggested hourly cron
that is a complete pass over the country every 7 hours, and the 8-hour
staleness window means the 8th firing starts the next sweep — i.e. **roughly
three sweeps a day, and any status change ESPN publishes lands in
`injury_events` within about 8 hours.** In steady state most firings do real
work; a firing that finds every scope fresh costs two small D1 reads and
**zero** ESPN calls.

Linking: 138 teams / 40 = **4 firings**, no network at all, and it only runs on
firings where the roster phase reported itself complete.

### Subrequest budget per firing (the number to watch)

20 fetches
+ per team ~110 athletes → 3 `espn_players` batches of 50
+ 1–2 injury batches (see below)
≈ **20 fetches + ~90 D1 batch calls**.

That is comfortably inside a paid-plan Worker (1000 subrequests) and **over**
the free-plan limit of 50. `refreshScoutRosters` already does 20 fetches +
~20 batches on the same account, so the account is evidently not on the free
tier — but if a limit ever bites, **`ROSTER_TEAMS_PER_RUN` is the one knob to
turn**, and lowering it to 10 just means 14 firings per sweep instead of 7.
Nothing else needs to change.

The injury write is kept small on purpose. A naive implementation would upsert
`injury_status` once per player per run (~110 statements per team) just to move
`last_seen`. Instead the differ splits the roster into *changed* (a handful,
usually zero) and *unchanged* (everyone else), and the unchanged get a bulk
`UPDATE ... WHERE athlete_id IN (100 ids)` — **2 statements instead of 110**.

---

## 3. The status vocabulary

`injury_status.status` and `injury_events.status` only ever contain one of:

```
out | doubtful | questionable | probable | active
```

`normalizeInjuryStatus(raw)` is the only thing that writes them.

| ESPN string | → | Note |
|---|---|---|
| `Out`, `O` | `out` | |
| `Inactive`, `Injured`, `I` | `out` | |
| `Injured Reserve`, `IR` | `out` | |
| `Suspended`, `Suspension` | `out` | **Judgment call.** Not an injury, but the availability question has the same answer, and the reason survives in `detail`. If suspensions ever need separating that is a 6th vocabulary word plus a schema note — not a remap. |
| `Doubtful`, `D` | `doubtful` | |
| `Questionable`, `Q` | `questionable` | |
| `Day-To-Day`, `DTD` | `questionable` | **Judgment call.** Both mean "might play". |
| `Game Time Decision`, `GTD` | `questionable` | |
| `Probable`, `P` | `probable` | |
| `Active`, `A`, `Available`, `Healthy` | `active` | |
| **anything else** | **`null`** | see below |

Matching is case-, accent- and punctuation-insensitive (`Day-To-Day`,
`day to day` and `DayToDay` are the same key).

### Unknown strings are logged, never mapped

`null` is load-bearing. When it comes back:

1. the player is **skipped** — no observation is built, so their stored status
   is left exactly as it was;
2. the raw string is written to `espn_ingest_log` as its own scope, one row per
   distinct string, with a count and a sample player;
3. it is `console.error`'d and lands in the job result's `errors[]`.

```sql
SELECT scope, detail FROM espn_ingest_log
 WHERE job = 'roster' AND scope LIKE '__unknown_status%';
```

Those scopes are never team ids, so they can never enter a roster batch, and
they are marked retryable so they can never be counted as abandoned. They exist
to be read by a human who then adds the word to `STATUS_MAP`.

The reason for all of that ceremony: **defaulting an unknown string to `active`
is the most dangerous single bug this feature could contain.** A player ESPN has
newly flagged with a word we have not seen would read as healthy on a scouting
page. Defaulting to `out` is no better — it buries a healthy starter. Unknown
means unknown.

---

## 4. The injury ledger — the rules, and why

`injury_status` is disposable current state, one row per player, overwritten.
`injury_events` is the product: an **append-only** ledger of transitions. It is
never updated and never deleted.

`diffInjuries(previous, current, {observedAt, week})` is pure, is the only
thing that decides what gets written, and has four outcomes:

| Situation | Event? | `injury_status` |
|---|---|---|
| never seen before | 1, `prev_status = NULL` | inserted, `first_seen = now` |
| status changed | 1, carrying the **old** status | `first_seen = now` |
| same status, same detail | **none** | `last_seen` only |
| same status, new detail | **none** | detail updated, **`first_seen` preserved** |
| in `previous`, absent from `current` | **none** | **nothing at all** |

- **Only transitions.** A player out for six weeks polled hourly is **2 rows,
  not 600**. `tests/espn.test.ts` polls an unchanged status 100 times and
  asserts zero events.
- **`first_seen` marks when the CURRENT status began** and is never reset by a
  run that merely re-observes it. ESPN edits injury blurbs constantly; "out
  since September 14" must not become "out since this morning" because the
  wording changed. Tested.
- **Disappearing is not recovery.** A player dropping out of the feed produces
  no event, no status write, and does not even move `last_seen`. Synthesising
  an `active` event there would fabricate the exact recovery date the ledger
  exists to record honestly. Tested.
- **Re-injury shows up.** Hurt week 3, back week 5, hurt again week 9 = three
  rows with the right `prev_status` on each. That pattern is the whole reason
  the table exists, and a current-status table cannot show it. Tested.

### Write order, and the failure mode it chooses

Events are written **before** statuses. If the invocation dies between the two,
the ledger holds a transition whose current-state row was not updated, so the
next run sees the old status and writes the **same transition again** — a
duplicate row in an append-only table: visible, and harmless. The other order
loses a transition permanently, and a transition nobody recorded is one nobody
can ever recover. **Prefer a duplicate to a hole.**

### Reading the previous picture

By `athlete_id`, not by team, so a mid-season transfer is one player with
continuous history rather than a fresh first sighting on the new team.

If `injury_status` cannot be read for a team, the injury half of that team is
**skipped entirely** for the run rather than guessed at — writing events
without knowing the previous state would spam the ledger with duplicates. The
`espn_players` half is already written and the team is retried next firing.

---

## 5. What happens when ESPN changes shape

It will. It is undocumented, unversioned and free. The design rule is that
**this layer must never be able to break the app** — scouting, fantasy,
pick'em and CFP must be unable to tell that ESPN had a bad day.

| Failure | What happens |
|---|---|
| ESPN 404s one team | Logged, stepped over. After `MAX_ATTEMPTS = 3` **permanent** failures the scope is abandoned so one dead team cannot occupy a slot in every future batch. |
| ESPN 429/5xx | Retryable: logged, **no attempt spent**, retried next firing. A bad afternoon at ESPN can never exhaust a scope's budget. |
| ESPN returns HTML / invalid JSON | `res.json()` throws → caught by `espnFetch` → treated as retryable network failure. |
| 200 with an empty/renamed `athletes` array | `extractRosterAthletes` returns `[]`; scope logged `error`/retryable with `note: "no athletes parsed"`, **not** marked done, and nothing is written. Symptom: `espn_players` stops growing while everything else is fine. |
| `headshot.href` renamed | Column goes NULL. Cards lose headshots. Nothing else changes. |
| `status` renamed or new vocabulary | Every affected player's status is left **unchanged**, and the raw strings appear in `espn_ingest_log` (§3). |
| `categories` restructured | `team_ids`/`athlete_ids` go NULL; the article is still stored and still readable. |
| `teams.id` stops being the ESPN id | 138 consecutive 404s, all logged, `espn_players` stays empty. Cannot corrupt anything. |
| The whole feed disappears | Every job returns a result object with `errors[]` populated. **Nothing throws into a caller.** |
| `espn-schema.sql` not applied | The unreadable-log error is caught by each exported function's own wrapper and returned as a failed result. (Note this differs from `scout.ts`, which deliberately rethrows.) |

Every exported function — `refreshEspnRosters`, `refreshEspnNews`,
`linkEspnToScout`, `espnIngestStatus` — has an outer `try/catch` returning an
`EspnJobResult`. The cron drivers catch again on top of that. **No existing
table is modified and no existing file is touched.**

### Health check

```sql
-- is anything actually landing?
SELECT COUNT(*) FROM espn_players WHERE season = 2026;
SELECT status, COUNT(*) FROM injury_status WHERE season = 2026 GROUP BY status;
SELECT * FROM injury_events WHERE season = 2026 ORDER BY observed_at DESC LIMIT 20;

-- what is stuck, and why?
SELECT job, scope, status, detail, done_at FROM espn_ingest_log
 WHERE season = 2026 AND status <> 'ok' ORDER BY done_at DESC;
```

or `espnStatus(env)` from `cron/refreshEspn.ts`, which never throws.

---

## 6. `injuries[]` IS EMPTY RIGHT NOW — and it is unproven that it fills

**State on 2026-08-23:** every athlete on every FBS roster has
`injuries: []`, and `status` is `{"name":"Active"}` for every single player.
It is **preseason**. Nothing has been reported because nothing has happened.

**What is unproven:** whether ESPN populates `injuries[]` on the college
football roster endpoint *at all*. The array exists on every athlete, which is
suggestive, and the equivalent field is populated on ESPN's NFL feeds — but
suggestive is not proven, and college injury reporting is far less formalised
than the NFL's. It is entirely possible that:

- the array fills in season (**the assumption this feature is built on**); or
- it never fills for college, and `status` alone carries availability (in which
  case we get `out`-vs-`active` transitions and no injury detail — degraded,
  still useful); or
- neither ever moves, and this feature produces one baseline row per player and
  nothing else, ever.

**How we will know, in September:**

1. **The first Saturday with games (week 1).** By the Monday, run:

   ```sql
   SELECT status, COUNT(*) FROM injury_status WHERE season = 2026 GROUP BY status;
   ```

   If every row still says `active` after a full weekend of football across 138
   teams, the feed is not carrying availability. That is the signal.

2. **Pick a player who is publicly, unambiguously out.** Every week there is at
   least one — a season-ending injury with wall-to-wall coverage. Find his
   `athlete_id` in `espn_players` and check:

   ```sql
   SELECT * FROM injury_status WHERE athlete_id = '...';
   SELECT * FROM injury_events WHERE athlete_id = '...' ORDER BY observed_at;
   ```

   If the app says `active` for a player the entire internet says is out, the
   feed is not the source we hoped for. **One known-out player is a sharper
   test than any aggregate**, because it distinguishes "the feed is empty" from
   "we are parsing it wrong".

3. **Check the raw feed by hand**, which costs nothing:

   ```
   curl -s ".../teams/333/roster" | jq '[.athletes[].items[] | select((.injuries|length) > 0)] | length'
   ```

   Non-zero means the array populates and any remaining problem is ours.

4. **Watch `espn_ingest_log` for unknown statuses** (§3). If the feed starts
   carrying availability words we do not map, they show up there rather than
   being silently flattened to `active` — and that query is the *first* thing
   to run if the numbers look too healthy.

**If it turns out the array never fills**, the fallback already works: `status`
alone still drives the vocabulary, and the whole pipeline — differ, ledger,
first_seen semantics — is unchanged. What is lost is `detail` (the injury type
and return date), not the history. The next thing to try would be ESPN's core
API athlete endpoint (`sports.core.api.espn.com/.../athletes/{id}/injuries`),
which is **not verified and not used here**; it is per-athlete, so it would
need its own batching design and a hard cap on how many players it polls.

Until one of those checks passes, **treat the injury history as instrumented
but unconfirmed**. The ledger is correct; whether anything ever gets written to
it is ESPN's decision, not ours.

---

## 7. Linking ESPN athletes to scout players

ESPN athlete ids are **not** CFBD player ids. `linkEspnToScout` resolves
`espn_players.scout_player_id` by **name within team**, and the contract is:

> **A miss is fine. A wrong match is not.** A NULL means one scouting card has
> no headshot. A wrong link means a card shows another human being's face next
> to somebody's stat line.

So every ambiguity is rejected rather than tiebroken:

- two **scout** players on a team normalise to the same name → nobody linked;
- two **ESPN** athletes on a team normalise to the same name → nobody linked;
- ESPN team string matches no scout team → **no links at all** for that team
  (never a fall-through to a global name pool).

`normalizePlayerName` strips case, accents (`José` → `jose`), punctuation
(`T.J.` → `t j`) and **trailing** generational suffixes (`Jr.`, `III`, `IV`).
Trailing only — stripping `\bv\b` anywhere would turn "Vince Young" into
"Young". `playerMatchKey` then removes spaces, so `Smith-Jones` and
`Smith Jones` cannot disagree.

Position is deliberately **not** part of the key: `scout_players` holds skill
positions only, and ESPN and CFBD disagree about ATH/WR and RB/FB constantly.
Adding a field two feeds disagree about loses correct matches without
preventing incorrect ones.

School matching reuses `matchSchool` / `buildSchoolIndex` /
`normalizeSchoolName` from `lib/cfp.ts` — imported, not reimplemented, so the
app cannot end up with two different opinions about whether Miami is Miami.

Only rows whose computed link **differs** from the stored value are written, so
a steady-state pass over ~15,000 athletes issues almost no writes. A link that
later becomes ambiguous (a transfer arrives with the same name) is actively set
back to NULL.

**Expected match rate is low and that is correct.** ESPN rosters are ~110
players per team; `scout_players` is QB/RB/FB/WR/TE only, ~25 per team. Most
ESPN athletes have no counterpart and land in `unmatched`, which is normal, not
an error. The number worth watching is `ambiguous` in the log detail — if it is
large, the normaliser needs work, not the threshold.

---

## 8. Cron wiring (NOT done — deliberate)

`src/index.ts` and `wrangler.jsonc` are **untouched**: the brief for this change
was not to modify existing files. Until the six lines below are added, **none
of this runs**.

| Cron | Handler | What it does |
|---|---|---|
| `5 * * * *` | `runRefreshEspnRosters` | 20 rosters + the injury diff; then links when rosters are current |
| `35 * * * *` | `runRefreshEspnNews` | one call, upsert `news_items` |

```jsonc
// wrangler.jsonc
"triggers": { "crons": [ /* ...existing... */ "5 * * * *", "35 * * * *" ] }
```

```ts
// src/index.ts
import { runRefreshEspnRosters, runRefreshEspnNews } from "./cron/refreshEspn";
// ...inside scheduled()'s switch:
case "5 * * * *":  ctx.waitUntil(runRefreshEspnRosters(env)); break;
case "35 * * * *": ctx.waitUntil(runRefreshEspnNews(env));    break;
```

If the account's cron-trigger cap bites (the README already warns about it),
call `runRefreshEspnRosters(env)` from the existing
`*/15 5-15 * * SUN,MON` scout week driver instead of giving it a slot. It is
bounded, idempotent and self-contained, so sharing a handler is safe — and
rosters are the one job that genuinely wants frequency, because that is where
injuries come from.

Also unrun: **`espn-schema.sql` itself.**

```
npx wrangler d1 execute cfb-dashboard-db --remote --file=./espn-schema.sql
```

`betting_line_history` is created by that schema but **nothing in this change
writes to it** — the `'lines'` job named in the schema comment is not
implemented here.

---

## 9. Assumptions that could not be verified

Listed because every one of them is a place this will break first.

1. **`injuries[]` populates in season.** §6. The biggest one by a distance.
2. **Live payload shapes.** The sandbox proxy denies `site.api.espn.com`, so
   the parsers were written against the shapes in the brief and my knowledge of
   the API, not against a response fetched by this code. The grouped
   `athletes[].items[]` shape in particular is *stated* in the brief and
   *assumed* in `extractRosterAthletes` — which is exactly why that function
   accepts three shapes instead of one.
3. **`injuries[]` entry structure** — `status`, `date`, `details.{type,
   location, side, detail, returnDate}`, `shortComment`/`longComment`. Inferred
   from ESPN's other sports. Every field is read defensively; a miss costs the
   `detail` string, not the status.
4. **Article `id`.** Assumed present. Falls back to the numeric id in
   `links.api.news.href`, then `dataSourceIdentifier`, then the web URL. If all
   four are absent the article is dropped rather than stored under a key that
   changes between polls (which would re-insert it hourly).
5. **The status vocabulary is complete.** It is not — see §3. That is why
   unknown strings are logged rather than mapped.
6. **`suspended` → `out` and `day-to-day` → `questionable`** are judgment
   calls, not facts. §3.
7. **ESPN team ids match `teams.id` for all 138**, not just the six spot-checked
   in the brief. A mismatch is a logged 404, nothing worse.
8. **`teams.classification = 'fbs'`** is the right filter and is populated —
   taken from `lib/cfp.ts:1481`, which already relies on it.
9. **D1 batch calls count toward the subrequest limit.** Assumed for the §2
   arithmetic. If they do not, the batch size is more conservative than it needs
   to be, which is the harmless direction.
10. **ESPN tolerates ~140 unauthenticated roster requests every 8 hours** from
    one Worker. No published rate limit exists to check against. If they start
    429ing, the retryable path handles it correctly and the sweep just takes
    longer — but raise `STALE_SEC.roster` rather than adding retries.
11. **No fetch timeout.** Workers' `fetch` has no timeout option and
    `AbortSignal.timeout` was left out to avoid a typing risk. A hung ESPN
    connection stalls the invocation and loses the remainder of *that* batch
    only — per-team progress is logged as it goes, so nothing is redone twice.
12. **`estimateCurrentWeek`** stamps `injury_events.week`. It is explicitly
    approximate and can be a day out at a week boundary. The column is
    nullable, best-effort, and used for reading the season back as a story —
    never for anything that has to be exact.
