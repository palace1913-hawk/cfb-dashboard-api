# CFP projection — model notes

Everything in `src/lib/cfp.ts` that is a judgement call rather than a rule,
written down with the reasoning, so that when the model says something stupid
in October there is a place to look up *why* it said it.

Nothing in here has ever been run against a completed season. The 2026 season
starts on 5 September and zero games have been played, so every number below is
calibrated against how the committee has historically behaved, not against
results. The last section is the list of things to re-check once there is real
data; it is not short, and it is the most important part of this document.

---

## 1. The composite

```
score = preseason_weight * preseason_score      # decays to zero by week 5
      + resume_score                            # every completed game
      + sos_score                               # 0 .. 8
      + rating_score                            # decays to a floor, never zero
      + championship_bonus                      # final weeks only
```

Then the list is ordered, then the head-to-head override is applied, then the
reasons are written. The whole of it is `scoreTeams()` — a pure function, no
D1, no `Env`, no clock.

### Units

There is one unit throughout, and it is *roughly one point per "a thing the
committee would mention"*. A win over an average team is 8. A bad loss is −9.
The whole preseason poll is worth 25 at its peak and nothing by October. That
choice is deliberate: it means a composite can be read directly ("Texas is 12
ahead of Georgia — that's about one quality win") instead of needing a
normalisation step nobody can explain.

---

## 2. The weights, and why each one is what it is

### 2.1 Preseason anchor — `preseason_score`, `preseason_decay` (default 5)

`preseason_score = 26 - rank` off the **week-1 Coaches Poll**, 0 for unranked.
So the preseason #1 carries 25 and the preseason #25 carries 1.

`preseason_weight = max(0, 1 - weeksPlayed / preseason_decay)`:

| weeksPlayed | 0 | 1 | 2 | 3 | 4 | 5+ |
|---|---|---|---|---|---|---|
| weight | 1.00 | 0.80 | 0.60 | 0.40 | 0.20 | **0.00** |
| max points | 25.0 | 20.0 | 15.0 | 10.0 | 5.0 | 0.0 |

**Why linear to exactly zero.** Real polls stop caring about August at roughly
this rate, and the committee's first release (early November) demonstrably does
not care at all. A preseason term that asymptotes instead of terminating would
leave a permanent thumb on the scale for whoever was hyped in August, which is
the single most-complained-about property of the human polls and the thing this
model most wants to avoid reproducing.

**Why the week-1 poll and not the current one.** Using the current poll would
make the model a lagging copy of somebody else's opinion, and the disagreement
with the AI ranking — which is the feature — would collapse into noise. The
week-1 poll is used as a *prior*, which is the only honest use of it.

**Why `weeksPlayed` and not the calendar week.** `weeksPlayed` is derived from
the data: the number of distinct weeks that have at least one completed game.
A week with no results has not been played, whatever the date says. This makes
week 0 / preseason fall out naturally rather than needing a special case, and
it means a stalled ingest cron degrades into "the model thinks it is earlier in
the season than it is" rather than "the model thinks everyone is 0-0 and
weights their résumé at full strength anyway".

### 2.2 Ratings — SP+ and FPI

`rating_score = 30 * rating_weight * (rating_percentile / 100)`, where the
percentile comes from the team's rank on the blended rating.

`rating_weight = max(0.35, 1 - weeksPlayed / 10)`:

| weeksPlayed | 0 | 2 | 4 | 6 | 7+ |
|---|---|---|---|---|---|
| weight | 1.00 | 0.80 | 0.60 | 0.40 | **0.35 (floor)** |
| max points | 30.0 | 24.0 | 18.0 | 12.0 | 10.5 |

**Why it decays but never reaches zero**, unlike the preseason term. The
committee never stops caring who is actually good — they say "eye test" and
mean approximately this. A floor of 0.35 leaves ratings worth about 10 points
in December, which is roughly one win: enough to separate two 11-1 teams,
never enough to put a 9-3 team ahead of an 11-1 one.

**The blend is `0.6 * SP+ + 0.4 * FPI`.** SP+ gets the larger share because it
is the more predictive of the two and because the schema already carries its
offence/defence split, which the AI digest uses. The two are on close enough
scales that a straight weighted mean is fine. If exactly one of them is
present, it is used alone; if neither is, the preseason poll is mapped onto
roughly the same scale (`(26 - rank) * 0.8 - 8`); if there is no poll either,
the team gets a below-average constant. **A missing ratings cron degrades the
ranking, it does not break it.**

### 2.3 Opponent quality — the yardstick everything else is measured against

Every résumé number in the model is a function of the **opponent's power
rank**, 1 = best, converted to a percentile: `100 * (n - rank) / (n - 1)`.

The power rating is the blended SP+/FPI above, plus a **record nudge**: up to
±3 points (`RECORD_NUDGE = 6`, scaled by `(winPct - 0.5)`, phased in over 6
weeks). A ratings system will happily call a 4-4 blue blood the ninth-best
team in the country all October. The committee will not, and neither will
anyone reading a reason that says "beat the 9th-best team (4-4)".

**Why opponent quality is NOT the model's own composite.** That would make the
model recursive — A's score depends on B's, which depends on A's — and
recursive rating systems need iteration to converge. That costs CPU on every
run and, worse, produces a number that cannot be explained in one sentence. SP+
and FPI are already opponent-adjusted by people who do this full time; using
them as the yardstick is both cheaper and more defensible.

### 2.4 Résumé — wins

```
credit = 8 * (0.35 + 0.65 * oppPercentile/100)     # 2.80 .. 8.00
       + quality_win     if the opponent's power rank <= 25   (default 6.0)
       + road_bonus      if won away, not neutral             (default 2.0)
       + 0.12 * min(margin, margin_cap)                       (cap default 21)
```

The win curve, in a 136-team field:

| opponent | base | + quality win | total |
|---|---|---|---|
| #1 | 8.00 | 6.0 | 14.00 |
| #10 | 7.65 | 6.0 | 13.65 |
| #25 | 7.08 | 6.0 | 13.08 |
| #50 | 6.11 | — | 6.11 |
| #90 | 4.57 | — | 4.57 |
| #136 | 2.80 | — | 2.80 |

**Why the floor is 35% and not zero.** Nobody gets nothing for winning a
football game. A model where beating a bad team is worth 0 would rank an idle
team identically to one that won, which is not how anybody watches the sport.

**Why margin is capped at 21 and worth only 0.12/point.** At the cap a win
earns 2.52 for margin — a third of the base credit. That is enough for "won
comfortably" to beat "survived", and nowhere near enough to make running up the
score worth doing. 70-0 and 28-7 credit identically, which is the explicit
instruction in the spec and the actual stated position of the committee.

**Why the road bonus is flat and neutral sites get nothing.** Winning in
somebody else's stadium is a real, roughly constant advantage surrendered; a
neutral-site kickoff game in Atlanta is not. Scaling the road bonus by
opponent quality was considered and rejected — it double-counts, because the
base credit already scales.

**The top-25 cliff is real and deliberate.** Beating #25 is worth 6.04 more
than beating #26. That is a discontinuity, and a smooth taper would be more
elegant. It is kept because the spec says "beating a top-25 team adds
`quality_win`", because the committee genuinely does treat "wins over ranked
teams" as a *category* rather than a gradient, and because it is the number a
reader can check against the printed reason. Flagged in §7 as a re-check.

### 2.5 Résumé — losses. **This asymmetry is the model.**

```
penalty = 1.5 + (bad_loss - 1.5) * clamp((oppRank - 1) / 59, 0, 1) ^ 1.25
        + 0.06 * min(margin, margin_cap)
        then * 0.9 if the loss was on the road (neutral gets no relief)
non-FBS opponent: bad_loss * 1.15, flat
```

| loss to | penalty |
|---|---|
| #1 | 1.50 |
| #5 | 1.76 |
| #10 | 2.21 |
| #20 | 3.32 |
| #25 | 3.94 |
| #40 | 5.97 |
| #60 and worse | **9.00** (the full `bad_loss`) |
| non-FBS | 10.35 |

**Why it is inverse and convex where the win curve is linear.** This is the
single most committee-like behaviour available. They will forgive a
three-point loss at Georgia forever and they will never forgive a home loss to
a 5-7 team. The exponent 1.25 keeps mid-table losses cheap — losing to the
25th-best team in the country costs 3.94, less than half a bad loss — and then
the curve reaches the full penalty at rank 60, which is exactly the "outside
the top 60 costs `bad_loss`" line the spec draws.

**Why losing margin counts half.** The committee notices a 45-point loss. They
do not notice it much. 0.06/point capped at 21 means a blowout adds at most
1.26 to the penalty.

**Why a non-FBS loss is 15% worse than the worst FBS loss.** It has to be
strictly worse than any loss inside the classification, or a team could lose to
an FCS opponent and be treated the same as one that lost to the 130th FBS team.

### 2.6 Strength of schedule — 0 to 8 points

Mean opponent percentile over games actually played, ranked 1 = toughest, then
converted back to a 0-8 contribution.

Small on purpose. SoS is the committee's stated *first tiebreaker*, not a major
term, so it is worth about one average win at the extreme — enough to separate
two similar résumés, never enough to rank a team on schedule alone. It is also
stored as `sos_rank` on every row and printed in every reason, because a
tiebreaker nobody can see is a tiebreaker nobody believes.

**A team with no completed games gets `sos_rank = NULL`, not 138th.** An
unplayed schedule is unknown, not easy.

### 2.7 Conference championship bonus

+3.0 for a Power Four champion, +1.5 for a Group of Six champion, applied only
from `weeksPlayed >= 12`. Before that every conference leader would carry it
and it would distinguish nothing.

It is small by design: under the 2026 straight-seeding rules a championship
buys a team a *place* in the field, not a *position* in it, so the bonus should
not be large enough to move a team past someone with a better résumé. Three
points is about a third of a quality win — a thumb, not a fist.

### 2.8 Ties

Ordered by: **score → SoS rank → fewer losses → power rank → school name.**
Name last so the order is deterministic run to run. Two genuinely identical
teams that swapped places every week would print phantom `delta` values, and a
"+1 / -1" nobody can explain is worse than no delta at all.

---

## 3. Worked example: a quality win

**Situation.** Team A, 4-0, wins 31-21 at the #7 team on the road. Team B, also
4-0, beats the #90 team at home 24-21 the same afternoon. Field of 136.

| | Team A (at #7, by 10) | Team B (vs #90, by 3) |
|---|---|---|
| base credit | 7.77 | 4.57 |
| quality win (opp ≤ 25) | +6.00 | — |
| road bonus | +2.00 | — |
| margin (capped at 21) | +1.20 | +0.36 |
| **résumé change** | **+16.97** | **+4.93** |

**A gains 12.04 on B in one week.** For scale, that is more than the entire
ratings term is worth by November (10.5), and about the gap between the #1 and
#6 team in a typical week's composite. This is the model's loudest single
event, which is correct: a road win over a top-10 team is the loudest single
thing that happens in a college football week.

Team A's printed reason: `Won at #7 Miami 31-21 — a top-25 win; SoS 12th; up 3 to #4`.

## 4. Worked example: a bad loss

**Situation.** Team C loses 21-25 at home to the #95 team. Team D loses 24-28
at the #2 team.

| | Team C (home, to #95) | Team D (road, at #2) |
|---|---|---|
| base penalty | −9.00 (the full `bad_loss`) | −1.55 |
| margin (4, half rate) | −0.24 | −0.24 |
| road relief (×0.9) | — | +0.18 |
| **résumé change** | **−9.24** | **−1.61** |

**C loses 7.63 more than D does — 5.75× the damage — for the same four-point
margin on the same Saturday.** That ratio is the number to argue about if the
model ever feels wrong, because it is the whole personality of the thing.

Team C's printed reason:
`Lost at home to Vanderbilt (95th) 21-25 — the kind of loss the committee does not forgive; SoS 41st; down 9 to #22`.

And in later weeks, once that loss is no longer "this week's" news, the reason
still explains why C is where it is:
`Beat Kentucky (74th) 38-10; still carrying the week 4 loss to Vanderbilt (95th); SoS 39th; held at #22`.

For comparison, the same loss to an FCS opponent would cost 10.59 — strictly
worse than any loss available inside the FBS.

---

## 5. How head-to-head is applied

`applyHeadToHead()`, run **last**, after the composite has ordered everybody.

> If A beat B, and A and B finish within **3.0 composite points** of each other,
> A is moved above B.

- **Why a gap at all.** Without it, one September win would outrank three
  months of everything else. The committee does not do that either — they
  invoke head-to-head to break a near-tie, not to overturn a gap. 3.0 points is
  roughly "half a quality win": wide enough to catch every case people actually
  shout about, narrow enough that a 12-point separation built over a season
  survives.
- **The lookback window is 6 places.** Bounded so the pass stays O(n) rather
  than O(n²), and because a head-to-head argument between #4 and #19 is not an
  argument anybody is having.
- **Termination is bounded at 3 passes, not looped until stable.** Cycles exist
  in real seasons — A beat B, B beat C, C beat A, all within a point — and
  there is no ordering that satisfies all three. Rather than spin, the pass
  runs a bounded number of times and leaves the cycle resolved by composite
  score, which is the only defensible answer. Verified: a three-team cycle
  terminates in 0 ms and returns a deterministic order.
- **A split head-to-head resolves to nothing.** Two teams that beat each other
  once each (does not happen in one FBS regular season, but the code does not
  assume that) return `null` — the honest answer is "head-to-head settles
  nothing here".
- **It is visible in the output.** A team promoted by the override gets
  `held above X on the head-to-head` in its reason. An override nobody can see
  is indistinguishable from a bug.

---

## 6. Preseason and week 0

With zero completed games:

- `weeksPlayed = 0`, so `preseason_weight = 1.0` and `rating_weight = 1.0`.
- `resume_score = 0` for everybody. `sos_score = 0`; `sos_rank` is **NULL**,
  not 138.
- The ranking is therefore **exactly** the preseason Coaches Poll (max 25
  points) plus the SP+/FPI blend (max 30 points). Ratings outweigh the poll,
  which is intentional: SP+ in August is a better predictor than the Coaches
  Poll in August, and an unranked team with a top-10 rating should appear.
- **Every reason says so, in those words:**
  `No games played: preseason #1 in the Coaches Poll, SP+ 3rd; ranking is a ratings projection, not a résumé`
  and for an unranked team, `unranked in the preseason Coaches Poll`.
- `cfpMeta()` returns `ready: false` until at least one game is complete. The
  page must label everything before November a **projection**, not a committee
  ranking — the real committee only releases from the second half of the season.
- The bracket still builds. All four Power Four champions are **projected** as
  their conference's highest-ranked team, every such seed carries
  `projected: true`, and `bracket.notes` contains a line naming all of them.

A team that has not played while others have (a week-1 bye) gets the same
treatment individually: `Has not played: preseason #14 …`.

---

## 7. The Workers AI side

Model id from `cfp_config.ai_model` (default
`@cf/meta/llama-3.1-8b-instruct-fast`), on/off from `cfp_config.ai_enabled`.

**What the AI is shown:** conference, record, SoS rank, SP+ and FPI with their
national ranks, and up to 12 results per team, for the top 60 teams by rating.

**What the AI is deliberately NOT shown:** the model's own ranking, the model's
composite score, and any ordering that encodes an opinion. The 60 teams have to
be chosen somehow, so they are chosen by rating — but they are then listed
**alphabetically**, so position in the list says nothing. The point of the
feature is a disagreement worth looking at; a digest that hands over the answer
produces agreement worth nothing.

### The system prompt, verbatim

```
You are a College Football Playoff selection committee member. You rank teams on their body of work: who they beat, who they lost to, where the games were played, and how hard their schedule has been. You forgive a close loss to an elite team and you punish a loss to a bad one. You do not reward running up the score.
You reply with JSON and nothing else. No preamble, no explanation, no markdown fences.
```

### The user prompt, verbatim

`{stage}` is one of the two sentences shown; `{digest}` is the alphabetical
block of team facts.

```
Season {season}, week {week}. {stage}

Below is every fact I have about the teams in contention: conference, record,
strength-of-schedule rank (1 = hardest), SP+ and FPI ratings with their national
ranks, and each team's results. In SP+, a higher overall rating is better.
The teams are listed alphabetically; the order carries no information.

{digest}

Rank the best 25 teams. Reply with a JSON array of exactly 25 objects and nothing else:
[{"rank":1,"school":"Exact School Name","reason":"one short sentence"}]

Rules:
- Use the school names exactly as they are spelled above. Do not invent teams.
- Every school you name must be one of the schools listed above.
- `rank` must run 1 to 25 with no gaps and no repeats.
- `reason` is one sentence, under 140 characters, about that team's résumé.
- Output only the JSON array. No markdown, no code fences, no commentary.
```

`{stage}` in the preseason:

```
No games have been played yet. Rank on returning talent, ratings and reputation, and say so in your reasons.
```

`{stage}` once games exist:

```
{weeksPlayed} week(s) of games have been played. Rank on the body of work so far, not on reputation.
```

A digest entry looks like this:

```
Alabama (SEC) 4-1 | SoS rank 12 | SP+ 21.4 (#6) | FPI 19.8 (#7)
Results: W 34-17 at Missouri; L 24-27 vs Vanderbilt; W 42-10 vs Kent State; W 31-20 at Wisconsin; W 28-14 vs Georgia
```

Call parameters: `max_tokens: 2600`, `temperature: 0.2`, hard timeout **45 s**
(`Promise.race` — the Workers AI binding has no abort signal worth relying on,
so the request may continue server-side; we simply stop waiting).

### How the answer is defended against

In order, and every step can only ever *remove* rows:

1. **Strip fences and extract.** Take the substring from the first `[` to the
   last `]` and `JSON.parse` it. Anything else → `status='error'`.
2. **Shape.** Non-objects dropped. `rank` is used only to order; the rank
   actually stored is the position in the surviving list, so a model that
   answers `1,2,2,4,7` still produces a clean 1..n.
3. **Name validation — the important one.** Every `school` is matched against
   the `teams` table: exact normalised match → a short validated nickname list
   (`ole miss`, `pitt`, `app state`, …) → `"Ohio St." → "Ohio State"` → a
   **unique** prefix match. Ambiguous or unmatched → **DROPPED**. "Miami"
   matching both `Miami` and `Miami (OH)` is exactly the ambiguity that
   produces a fabricated ranking, so ambiguity resolves to nothing.
   The nickname list itself is validated against the index, so it cannot
   introduce a school the database does not have either.
4. **Duplicates dropped.** Two entries resolving to the same school keep the
   first.
5. **Clamped to 25.**
6. **Facts come from our data, never the AI's.** `wins`, `losses`,
   `sos_rank` and `conference` on an `ai` row are read from the model's own
   loaded data. The AI supplies a rank and a sentence, nothing else. `score` is
   stored `NULL` — the AI does not produce a composite, and inventing one would
   make the two sources look more comparable than they are.
7. **Shortfall recorded.** `cfp_runs.detail` carries `stored`, `shortfall`,
   `droppedUnmatched` and `droppedDuplicate` as JSON. A partial AI ranking is
   fine; a fabricated one is not.

**`computeAiRanking()` cannot throw.** AI disabled, no `AI` binding on the
Worker, timeout, prose instead of JSON, 25 hallucinated schools — every path
ends in a `cfp_runs` row with `status='error'` or `'skipped'` and a clean
return value. `runCfp()` always runs the model first, and the model ranking is
already committed to D1 before anything in the AI path executes.

---

## 8. Bracket rules implemented (2026)

- **12 teams. 5 automatic bids, 7 at-large.**
- Automatic: the four Power Four champions (ACC, Big Ten, Big 12, SEC), plus
  the **highest-ranked Group of Six team** (American Athletic, Sun Belt,
  Mid-American, Conference USA, Mountain West, Pac-12) — champion or not.
- **STRAIGHT SEEDING — the 2026 change, and the thing most likely to be
  implemented wrong.** The four highest-ranked teams **overall** get the byes,
  whether or not they won anything. Nothing in `buildBracket()` reserves a seed
  for a champion; an automatic bid guarantees a *place* in the field, never a
  *position* in it. Verified against a synthetic 138-team season: a Group of
  Six team ranked 3rd received the 3 seed **and a bye**, while two Power Four
  champions ranked 6th and 8th received neither.
- Notre Dame (`FBS Independents`) is at-large eligible and gets no automatic
  bid and no championship bonus.
- Seeds 5-12 play 5v12, 6v11, 7v10, 8v9 at the **better seed's** home stadium
  (`host: true` on the higher seed).
- Before championship week, each Power Four champion is **projected** as that
  conference's highest-ranked team, `projected: true` is carried onto the seed
  and into `cfp_bracket.projected`, and `bracket.notes` names every seed
  resting on a projection.
- A champion who is somehow outside the ranking is still seeded — last, behind
  everyone ranked — with a note saying so. That is what "automatic" means.
- `cfp_bubble` gets ranks 13-17 with notes (`first team out`, …).

**Champion detection.** `games` has no "this was the title game" flag, so
`detectChampions()` identifies one by the three properties every Power Four
championship game has and no regular conference game has: **week ≥ 13, both
teams in the same conference, neutral site.** A conference that does not match
falls back to a projection — wrong, but visibly labelled, not broken.

---

## 9. Schema note

`cfp-schema.sql` gained one additive column: `cfp_bracket.projected INTEGER
DEFAULT 0`, because there was nowhere else to record that a seed's automatic
bid rests on a championship nobody has won yet, and the page has to be able to
say "projected ACC champion" rather than asserting it.

If a database was created from an earlier copy of the schema, `cfp.ts` detects
the column's absence with one `PRAGMA table_info(cfp_bracket)` per run and
writes without it. To add it in place:

```sql
ALTER TABLE cfp_bracket ADD COLUMN projected INTEGER DEFAULT 0;
```

`src/types.d.ts` gained `AI: Ai;`. The binding still has to exist in
`wrangler.jsonc` for the AI ranking to run:

```jsonc
"ai": { "binding": "AI" }
```

Without it, `computeAiRanking()` logs `status='skipped'` and returns; the model
ranking is unaffected.

---

## 10. Assumptions to re-check once real results exist

Ordered by how much damage each one does if it is wrong.

1. **Every weight in §2 is calibrated against remembered committee behaviour,
   not against data.** Nothing here has seen a real result. The first honest
   calibration is available the Tuesday after the committee's first release:
   diff this model's top 25 against theirs, and tune `quality_win` and
   `bad_loss` first — they are the two terms with the largest effect.
2. **The top-25 quality-win cliff (6.04 points between beating #25 and #26).**
   Deliberate, spec-faithful, and the most likely thing to look silly in a
   printed reason. If it does, the fix is a taper over ranks 20-30 rather than
   a step, and it belongs in `winCredit()`.
3. **`bad_loss` reaching full strength at rank 60.** 60 out of ~136 is
   "outside the top 60" as the spec words it, but it is also *above the median*,
   which means the median FBS loss costs close to the maximum. If November
   rankings look too harsh on 3-loss teams, this rank is the dial.
4. **Résumé is a SUM, not an average.** A team that has played 11 games has had
   more chances to earn credit than one that has played 10. Within a season
   that difference is at most one bye week and it is arguably correct (you get
   credit for playing), but it has never been checked against a real week where
   half the conference was idle. If idle teams fall further than they should,
   this is why.
5. **The record nudge (±3 points on opponent quality) is a guess.** It exists
   to stop the model calling a 4-8 blue blood a quality win. Whether ±3 is
   enough — or too much — is unknowable until October.
6. **Championship game detection: `week >= 13` + same conference + neutral
   site.** Corroborated against how the P4 title games are actually played
   (Charlotte, Indianapolis, Arlington, Atlanta), *never observed in this
   database*. If CFBD marks one non-neutral, or a conference moves its game to
   a campus, that conference silently falls back to a projection. **Check this
   the first week of December, before anything else.**
7. **`season_type = 'regular'` excludes conference championship games?** It
   should not — CFBD files them as regular season — but that has not been
   verified in this database. If title games turn out to be `'postseason'`,
   §8's champion detection never fires and the filter in `loadSeasonData()`
   needs widening.
8. **`json_extract(detail_json, '$.offense.rating')` / `'$.defense.rating'`.**
   Same assumption `scout.ts` documents and for the same reason: the
   `$.offense` shape is confirmed by `routes/fantasyScout.ts`, `$.defense` is
   corroborated but not directly observed. Only the AI digest reads them, so a
   wrong path costs some prompt detail and nothing else — but it should be
   checked once ratings exist.
9. **`poll_ranks` week 1 is the preseason Coaches Poll.** The loader uses
   `MIN(week)` rather than a hard-coded 1, so a poll first published in week 0
   or week 2 still anchors correctly — but if the *first* Coaches Poll in the
   table is ever an in-season one (a backfill that skipped August, say), the
   anchor silently becomes a week-3 poll. Worth a sanity check on the first
   real run.
10. **SP+ and FPI are assumed to be on comparable scales** for the `0.6/0.4`
    blend. Both are points-above-average-ish and the blend is only used to
    produce a *rank*, so a scale mismatch would have to be large to matter —
    but it has not been measured.
11. **Team-name identity across tables.** `games.home_team`, `teams.school`,
    `poll_ranks.school`, `team_ratings.team` and `team_records.team` are all
    assumed to be the same strings. Everything in this file joins on them
    directly. `scout.ts` has not reported a mismatch, but the résumé of a team
    whose `games` name differs from its `teams` name would silently be empty —
    which would look like a team that never played rather than like a bug.
    **A team showing 0-0 in week 6 is this, until proven otherwise.**
12. **Ties are discarded, not scored.** Overtime means FBS games do not end
    tied, so an equal-score "completed" row is treated as bad data and skipped
    entirely — it counts as neither a win nor a loss and does not contribute to
    `weeksPlayed`. If a genuine tie ever appears, the team's record will be
    short by one game.
13. **`AI_DIGEST_TEAMS = 60` and `max_tokens: 2600` have not been measured
    against a real prompt.** With a full 60-team digest carrying 12 results
    each, the prompt may exceed what the default model handles well, and 2600
    output tokens may not fit 25 reasons. If the AI starts returning truncated
    JSON, cut the digest to 40 teams before raising the token ceiling.
14. **The AI nickname alias list is short and untested against a real model's
    output.** Whatever it drops shows up in `cfp_runs.detail.droppedUnmatched`
    — read that list after the first few runs and add what is genuinely
    ambiguous. Do not add anything that resolves ambiguously.
