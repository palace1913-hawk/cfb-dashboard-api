# CFP Projection — model spec and API contract

Projects the College Football Playoff selection committee's weekly top 25 and
the 12-team bracket, and runs a Cloudflare Workers AI ranking beside it for
comparison.

## The 2026 rules this must implement

Verified against the CFP's published 2026 format:

- **12 teams.**
- **5 automatic bids:** the champions of the four Power Four conferences (ACC,
  Big Ten, Big 12, SEC), plus the **highest-ranked Group of Six team** (American,
  Sun Belt, MAC, Conference USA, Mountain West, Pac-12) — that team need not be
  a conference champion.
- **7 at-large**, the highest-ranked teams remaining. Notre Dame (an Independent)
  is eligible as an at-large.
- **Straight seeding — this is the 2026 change.** The four highest-ranked teams
  OVERALL get first-round byes, whether or not they won a conference. Do not
  reserve byes for champions; the old "top four champions get byes" rule is gone
  and implementing it would be wrong.
- Seeds 5-12 play the first round **at the better seed's home stadium**
  (5v12, 6v11, 7v10, 8v9).
- The real committee releases rankings **weekly on Tuesdays in the second half
  of the season only** (~6-7 releases). This feature projects from week 1
  anyway; label pre-November output as a projection, not a committee ranking.

Conference groupings, from the `teams` table's `conference` column:
- Power Four: `ACC`, `Big Ten`, `Big 12`, `SEC`
- Group of Six: `American Athletic`, `Sun Belt`, `Mid-American`,
  `Conference USA`, `Mountain West`, `Pac-12`
- `FBS Independents` (Notre Dame): at-large eligible, no auto bid.

## The model

Committee-mimicking. Every component must be explainable in one sentence,
because the page prints a reason per team.

**Composite score per team, recomputed each week:**

```
score = preseason_weight * preseason_score
      + resume_score
      + sos_score
      + rating_score
      + championship_bonus
```

1. **Preseason anchor, decaying.** `preseason_score` is derived from the week-1
   Coaches Poll (`poll_ranks` where `poll = 'Coaches Poll'`), e.g. `26 - rank`,
   0 for unranked. Weight `preseason_weight = max(0, 1 - weeksPlayed / DECAY)`
   with `DECAY` from `cfp_config.preseason_decay` (default 5), so it is gone by
   about week 5 — which is roughly how fast real polls stop caring about August.

2. **Résumé.** For each completed game:
   - Win: base credit scaled by opponent quality (opponent's percentile among
     FBS by rating/record). Beating a top-25 team adds `quality_win`. Winning on
     the road adds `road_bonus`. Neutral sites count as neither.
   - Loss: penalty INVERSELY scaled by opponent quality — losing to the #1 team
     costs very little, losing to a team outside the top 60 costs `bad_loss`.
     This asymmetry is the single most committee-like behaviour in the model.
   - Margin contributes, capped at `margin_cap` (default 21) so 70-0 is worth
     the same as 28-7. The committee does not reward running up the score.

3. **Strength of schedule.** Rank every team by the average quality of
   opponents played so far; convert that rank to a score contribution. The
   committee names SoS as its first tiebreaker, so it must be visible in the
   output: store `sos_rank` on every row.

4. **Ratings.** A blend of SP+ and FPI from `team_ratings` (`system` values
   `'sp'` and `'fpi'`; SP+ carries `rating`/`ranking` plus
   `detail_json.offense` / `.defense`). This keeps early-season output sane
   before résumés exist. Weight it DOWN as weeksPlayed grows — the mirror of the
   preseason decay.

5. **Conference championship bonus** applies only in the final weeks, once
   champions are known or projected.

6. **Head-to-head override, applied last.** If A beat B and they finish within
   a small score gap, A is placed above B. The committee states it does this
   explicitly, and it is the correction people notice when it is missing.

Ties break by: head-to-head, then SoS rank, then fewer losses, then rating.

**Output:** top 25 with `rank`, `delta` versus the same source last week,
`wins`/`losses`, `sos_rank`, and a one-line `reason` in plain English — e.g.
`"Beat #7 Miami on the road; SoS now 12th"` or `"Idle; passed by two-loss teams"`.

## The AI side

Same season data, independent ranking, via the Workers AI binding
(`env.AI.run(model, ...)`, model id from `cfp_config.ai_model`).

- Send a COMPACT factual digest: each team's record, results with opponent and
  score, SoS rank, SP+/FPI. Do not send the model's own ranking — the point is
  an independent opinion, not agreement.
- Require strict JSON back: `[{ "rank": 1, "school": "...", "reason": "..." }]`,
  25 entries. Validate hard.
- **Every school name must be matched against the `teams` table. Drop anything
  that does not match rather than inserting a hallucinated school.** If fewer
  than 25 valid entries come back, store what validated and record the shortfall
  in `cfp_runs.detail`. A partial AI ranking is fine; a fabricated one is not.
- Wrap the whole call so an AI failure NEVER blocks the model ranking. Log to
  `cfp_runs` with `status='error'` and move on.
- Store with `source = 'ai'`.

## API — `/api/cfp`

### `GET /api/cfp/meta`
```json
{ "season":2026, "week":0, "weeksPlayed":0, "ready":false,
  "lastRun":{"model":1787...,"ai":1787...}, "aiModel":"@cf/...", "aiEnabled":true }
```

### `GET /api/cfp/rankings?week=&source=`
`source` omitted returns BOTH, plus the disagreement set — that comparison is
the feature, so the API computes it rather than making the page do it.
```json
{ "season":2026, "week":3,
  "model":[{"rank":1,"school":"Ohio State","conference":"Big Ten","delta":0,
            "wins":3,"losses":0,"sos_rank":41,"reason":"..."}],
  "ai":[ ...same shape, reason from the model... ],
  "disagreements":[{"school":"Texas","modelRank":4,"aiRank":11,"gap":7}] }
```

### `GET /api/cfp/bracket?week=`
```json
{ "season":2026,"week":3,
  "seeds":[{"seed":1,"school":"...","conference":"...","bid":"champ",
            "bye":true,"opponent":null,"host":false,"model_rank":1}],
  "firstRound":[{"home":{"seed":5,...},"away":{"seed":12,...}}],
  "bubble":[{"rank":13,"school":"...","note":"first team out"}] }
```

### `GET /api/cfp/history?school=`
That team's rank by week, both sources — drives a sparkline.

### `POST /api/cfp/admin/run`
`{ admin_key, week?, source? }` → recompute. `source` one of `model`, `ai`,
`both` (default). Same `admin_key` from `ff_config` the other admin routes use.

Errors: `{ "error": "..." }` with 400 / 403 / 503 (`ready:false`).
