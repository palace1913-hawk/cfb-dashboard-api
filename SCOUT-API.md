# `/api/scout` contract

All responses JSON. `season` defaults to `CFBD_SEASON`. All read routes are
open; write routes take `manager_id` in the body (same identity the shared
sign-in creates — an `ff_managers.id`).

Percentiles and trends are precomputed into `scout_season_stats` by the weekly
job. Routes read, they do not aggregate across all of FBS on the fly.

---

### `GET /api/scout/meta`
```json
{ "season":2026, "currentWeek":3, "weeksPlayed":2,
  "conferences":["ACC","American",...],
  "teams":[{"team":"Alabama","conference":"SEC"}],
  "positions":["QB","RB","WR","TE"],
  "ready": true }
```
`ready:false` means no weeks are scored yet — the page shows its preseason
state instead of empty tables.

### `GET /api/scout/hot`
Who's hot / who's not. `scope=conference|team|all`.

| param | default | notes |
|---|---|---|
| `scope` | `all` | |
| `conference` | — | required when `scope=conference` |
| `team` | — | required when `scope=team` |
| `position` | all | `QB\|RB\|WR\|TE` |
| `window` | `3` | weeks in the recent window |
| `metric` | `fpts` | `fpts` or `usage` |
| `min_games` | `2` | |
| `limit` | `15` | per direction |

```json
{ "season":2026,"week":5,"window":3,"metric":"fpts","scope":"conference",
  "conference":"SEC",
  "hot":[{"player_id":"...","name":"...","team":"...","position":"RB",
          "recent":18.4,"prior":9.1,"delta":9.3,"games":3,
          "usage_trend":0.08,"note_count":2,"watched":true}],
  "not":[ ... ] }
```

### `GET /api/scout/top`
This week's top players by position.
`week` (default: latest scored), `position`, `conference`, `team`, `limit` (default 10).
```json
{ "season":2026,"week":4,
  "byPosition":{"QB":[{"player_id":"...","name":"...","team":"...","fpts":31.2,
                       "line":"324 pass yds, 3 TD","usage":0.71,"ppa":0.41}], "RB":[...] } }
```

### `GET /api/scout/player/:playerId`
Everything for one player.
```json
{ "player":{"player_id":"...","name":"...","team":"...","conference":"SEC",
            "position":"WR","jersey":"3","class_year":"SO",
            "stars":4,"recruit_rating":0.94},
  "season":{"games":4,"fpts":62.1,"ppg":15.5,"best":24.0,"floor":6.0,"boom":2,
            "usage_avg":0.24,"ppa_avg":0.33,
            "trend":4.2,"usage_trend":0.05,"buy_sell":18.0},
  "gameLog":[{"week":1,"opponent":"Troy","fpts":12.4,"usage":0.21,"ppa":0.28,
              "line":"5 rec, 78 yds, 1 TD"}],
  "schedule":[{"week":5,"opponent":"LSU","home_away":"away",
               "opp_def_sp":-14.2,"opp_def_rank":6}],
  "notes":[{"id":12,"week":3,"grade":"B+","note":"...","created_at":1234567890}],
  "watched":true }
```
`buy_sell` > 0 = efficiency running ahead of production (buy). < 0 = sell.

### `GET /api/scout/schedule-strength?team=&from=&to=`
```json
{ "team":"Alabama","games":[{"week":5,"opponent":"LSU","home_away":"away",
   "opp_def_sp":-14.2,"opp_def_rank":6}], "avg_opp_def_rank": 31.4 }
```

### `GET /api/scout/search`
Find any player in the FBS pool. `q` (min 2 chars, matches name or team),
optional `position`, `conference`, `team`, `limit` (default 25, max 100),
`manager_id` for the watched/note_count flags.

LEFT JOINs the rollup, so players with no games still return — which in
preseason is everyone.
```json
{ "season":2026, "query":"Manning", "count":3,
  "players":[{"player_id":"...","name":"...","team":"...","conference":"SEC",
              "position":"QB","jersey":"16","class_year":"FR","stars":5,
              "games":0,"ppg":null,"trend":null,"watched":false,"note_count":0}] }
```

### `GET /api/scout/watchlist?manager_id=`
Tracked players with their current trend, so the watchlist doubles as the
season tracker.
```json
{ "manager_id":1,"season":2026,
  "players":[{ ...same shape as /hot rows..., "latest":{"week":4,"fpts":12.4},
               "grade":"B+","note_count":3 }] }
```

### `POST /api/scout/watchlist`
`{ "manager_id":1, "player_id":"...", "remove":false }` → `{ "ok":true, "watching":true }`

### `POST /api/scout/note`
`{ "manager_id":1, "player_id":"...", "week":3, "grade":"B+", "note":"..." }`
→ `{ "ok":true, "id":12 }`. `grade` and `note` both optional, at least one required.

### `DELETE /api/scout/note/:id?manager_id=`
Scoped to the owner — you can only delete your own notes.

### `GET /api/scout/notes?manager_id=&player_id=`
→ `{ "notes":[ ... ] }`

---

## Errors
`{ "error": "human-readable" }` with 400 (bad input), 403 (wrong owner),
404 (unknown player), 503 (`ready:false` and the route needs scored weeks).
