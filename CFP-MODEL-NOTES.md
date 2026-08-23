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
national ranks, up to 12 results per team, and — new, see §7.1 — a one-line
`Context:` block carrying returning production, roster talent rank, recruiting
class rank, the betting market on that team's remaining games, and its last
three games against its season. For the top **50** teams by rating (was 60; §7.2
explains why the number came down).

**What the AI is deliberately NOT shown:** the model's own ranking, the model's
composite score, and any ordering that encodes an opinion. The 50 teams have to
be chosen somehow, so they are chosen by rating — but they are then listed
**alphabetically**, so position in the list says nothing. The point of the
feature is a disagreement worth looking at; a digest that hands over the answer
produces agreement worth nothing.

### 7.1 The context fields — why the digest carries them

**The model cannot know this season.** Its training predates 2026 entirely, so
every fact it has arrives in the prompt, and until now the prompt carried five
of them. The same D1 database — populated by crons this app already runs for
other features — held a great deal more, and the digest threw it away at the
prompt boundary. Each field below is in for a specific reason, and none of it
is read by `scoreTeams()`: **the ranking did not change, only what the AI is
told.**

| Field | Source | Why it is worth its tokens |
|---|---|---|
| `RetProd a%/b%` | `ff_team_context.returning_ppa` / `.returning_usage` | Returning production is the single most predictive preseason signal in the sport, and it is exactly the kind of fact a model trained two years ago cannot guess. `a` = percent of last season's PPA returning, `b` = percent of usage. |
| `Talent #n` | `ff_team_context.talent`, ranked here | Roster talent, as a rank. The raw composite (~500-1000) means nothing without the field around it: "Talent 892" says nothing, "Talent #4" says everything. |
| `Recr #n` | `recruiting_teams.rank` for this season | Incoming class rank — a coarse but real proxy for how the roster is trending. |
| `Mkt fav x/y rem, avg s` | `games` ⋈ `betting_lines` | The betting market on the team's **remaining** games. It is the sharpest single estimate of team quality that exists, it is priced by people with money at risk, and it reprices every three hours while SP+ moves weekly. It is also the only field that describes what is *coming*. |
| `L3 w-l m/g vs s season` | completed `games` | Last three games beside the season to date. A season average flattens a trend into one number; a team that lost twice in September and has since beaten three ranked teams reads identically to one that did the reverse. |

Deliberately **not** carried, though the columns exist:

- **`ff_team_context.sp_off_rating` / `.sp_off_rank`.** `refreshTeamContext()`
  in `routes/fantasyScout.ts` fills these from the **prior** season's
  `/ratings/sp` while writing the row under the *current* season. Printing a
  stale offensive rating next to this season's overall SP+ would read as a
  contradiction inside our own data.
- **`ff_team_context.pace` / `.run_rate`.** Style, not quality. A committee does
  not rank on tempo.
- **`recruiting_teams.points`.** The rank is the whole signal; the raw point
  total needs the rest of the field beside it to mean anything.

**Every field degrades to ABSENT, never to a wrong number.** This is the rule
the whole section is built around: a team with no `ff_team_context` row prints
no `Context:` line at all, a team with a recruiting rank and nothing else prints
only `Recr #12`, and nothing anywhere prints `Talent #0`, `RetProd N/A` or
`Mkt fav 0/0`. The model cannot tell our fabricated zero from a real one, and it
will rank a team down for a fact nobody measured. Silence is strictly safer:

- `returning_ppa` / `returning_usage` of `0`, `null`, `""` or anything above
  100 → the field is omitted. No FBS team returns exactly none of its
  production, so a 0 in that column is an ingest that wrote a null as a number.
- `talent` of 0 or null → **no talent rank**, and the team is left out of the
  talent ranking entirely rather than sorted to the bottom of it. A missing row
  is not a bad roster.
- `recruiting_teams.rank` of 0 → dropped, because `#0` reads as the best class
  in the country.
- A remaining game with no line does not count toward `y`; a team with no
  remaining lines at all has no `Mkt` bit. `0` counts as a genuine pick'em
  (a real line, favourite of neither side), which is why it is kept.
- The last-3 block is omitted while the window **is** the season (three games or
  fewer), because "+11.2 over the last three, +11.2 over the season" is one fact
  printed twice and any reader will infer a comparison that was never there.

The legend that explains these abbreviations is emitted **one line per field
that actually appears in the digest**. A preseason prompt has no market and no
form, so it gets no market or form legend — teaching a model to look for a field
that is not there makes it hunt for it.

### 7.2 The token budget — measured, finally

Assumption 13 in §10 used to read "`AI_DIGEST_TEAMS = 60` and `max_tokens: 2600`
have not been measured against a real prompt". They have now, against a
synthetic worst case: **late November, 12 results per team, every context field
populated for every team**, with real FBS school names (name length matters —
synthetic `Team 042 State` names inflate the count by ~10%).

Two counts are given because tokenisation is model-specific: a **pessimistic**
one (letters at 4.5 chars/token, digit groups at 2 chars/token, every
punctuation mark its own token — this over-counts long school names) and the
naive **chars/4**. The truth sits between them, nearer the pessimistic figure
for a digest this numeric.

| Prompt | chars | pessimistic tokens | chars/4 |
|---|---|---|---|
| 60 teams, before this change | 22,775 | ~8,900 | ~5,700 |
| 60 teams, with context | 30,493 | ~12,300 | ~7,600 |
| **50 teams, with context (shipped)** | **25,867** | **~10,400** | **~6,500** |
| 50 teams, preseason (no market, no form) | 9,347 | ~3,600 | ~2,300 |
| explain prompt, 8 teams, before | 5,564 | ~2,100 | ~1,400 |
| explain prompt, 8 teams, with h2h + common opponents | 7,017 | ~2,600 | ~1,800 |

Against a 24,000-token window with `max_tokens: 2600` reserved for the reply, 60
teams *with* context came out at ~12,300 — closer to the ceiling than anything
should sit, and the old 60-team prompt was already at ~8,900 without anybody
having checked. So **`AI_DIGEST_TEAMS` came down from 60 to 50**, and the
per-team detail stayed.

That trade is deliberately this way round. Teams 51-60 by rating are teams
nobody puts in a top 25: a team dropped from the digest costs a candidate that
was never going to be picked, whereas a field dropped from a team costs the
model the reason to pick correctly among the ones that were. If the prompt ever
needs to shrink again, take teams off — 40 is still comfortable — and do not
truncate a team's block half way through.

### 7.3 The explain pass gets two things the ranking pass does not

`explainDisagreements()` argues about ~8 teams rather than ranking 50, so it can
afford comparisons that are O(pairs). Both are computed for the disagreement set
only, and both are absent from the 60-team digest for that reason: 8 teams is 28
pairs, 60 would be 1,770.

1. **Head-to-head between any two teams in the set.** The one piece of evidence
   that settles an argument outright, and the prompt could not see it: it was
   handed each team's results separately and had to notice that `L 24-27 vs
   Georgia` in one block and `W 27-24 vs Alabama` in another were the same
   football game. Models do not reliably notice, and when they miss it they
   write an explanation that ignores the result the reader is shouting about.
2. **Common opponents, with both results.** This is precisely the comparison a
   committee member makes — "they both played Auburn; one won by 11 on the road,
   the other lost at home" — and it was the comparison the prompt made
   impossible. Capped at **3 shared opponents per pair, 36 lines overall**, most
   recently played first; a pair that met the same opponent twice carries the
   later meeting, because that is the one that describes the teams as they are
   now.

Both blocks are omitted entirely when empty. An empty `COMMON OPPONENTS:`
heading is an invitation to invent entries under it, which is the one failure
mode worse than not asking.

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

{legend}

{digest}

Rank the best 25 teams. Reply with a JSON array of exactly 25 objects and nothing else:
[{"rank":1,"school":"Exact School Name","reason":"one short sentence"}]

Rules:
- Use the school names exactly as they are spelled above. Do not invent teams.
- Every school you name must be one of the schools listed above.
- `rank` must run 1 to 25 with no gaps and no repeats.
- Output only the JSON array. No markdown, no code fences, no commentary.

The `reason` field is the part people read, so it has to earn its place:
- One sentence, under 140 characters.
- It MUST cite at least one specific number from that team's line above —
  its SP+ rank, its FPI rank, its SoS rank, its record, or a named opponent.
  "Strong returning talent" tells the reader nothing they did not already know.
- Every reason must be DIFFERENT. If two teams look alike, name the thing that
  separates them, and say why one is ahead of the other.
- Never reuse a phrase across two teams. Twenty-five teams, twenty-five distinct
  sentences. A reason that would be equally true of another team is a wasted line.
- Say what is WRONG with a team too. A team ranked 20th has a flaw worth naming.

Bad:  "High SP+ rating and strong returning talent."   (true of everyone)
Good: "SP+ 3rd but FPI only 19th — the ratings disagree about this one."
Good: "Toughest schedule played (SoS 4th) and the only loss came at #1."
```

`{legend}` is emitted **only for the fields the digest actually contains**, and
the whole block including the paragraph after it is omitted when no team has a
`Context:` line at all. In full it reads:

```
In the Context line:
- RetProd a%/b% = the share of last season's production this team returns:
  a = percent of PPA (points added), b = percent of usage. Higher = more of
  last year's team is still on the field. This is the strongest single
  predictor of a team's level there is, and you have no other source for it.
- Talent #n = national rank of the roster's recruiting-composite talent, 1 = best.
- Recr #n = national rank of this team's {season} recruiting class, 1 = best.
- Mkt fav x/y rem, avg s = the betting market on this team's REMAINING games:
  it makes them the favourite in x of the y unplayed games that have a line,
  at an average spread of s FROM THEIR SIDE — negative means favoured by that
  many points, positive means underdog. This is a live market, not a rating.
- L3 w-l m/g vs s season = record and average scoring margin over the last three
  games, against the same average across the whole season. When the two differ,
  the team is trending; the season figure alone hides that.

A Context line carries only the facts we actually have, and a team with none
of them has no Context line at all. A missing field means we do not know it,
not that it is zero — judge that team on what is there.
```

`{stage}` in the preseason:

```
No games have been played yet. Rank on returning talent, ratings and reputation, and say so in your reasons.
```

`{stage}` once games exist:

```
{weeksPlayed} week(s) of games have been played. Rank on the body of work so far, not on reputation.
```

A digest entry for a team we know everything about looks like this — three
lines, and the middle one is new:

```
Alabama (SEC) 9-1 | SoS rank 12 | SP+ 21.4 (#6) | FPI 19.8 (#7)
Context: RetProd 68%/61% | Talent #4 | Recr #12 | Mkt fav 7/9 rem, avg -8.4 | L3 3-0 +18.7/g vs +11.2 season
Results: W 34-17 at Missouri; L 24-27 vs Vanderbilt; W 42-10 vs Kent State; W 31-20 at Wisconsin; W 28-14 vs Georgia
```

A team we know less about prints less, and **prints no placeholder for what is
missing**. No `ff_team_context` row, no recruiting rank, no remaining line, and
only three games played:

```
Kent State (Mid-American) 2-1 | SoS rank 96 | SP+ -14.2 (#121) | FPI -12.8 (#118)
Results: L 10-42 at Alabama; W 24-21 vs Ohio; W 31-17 vs Akron
```

That is the whole point of the section: the second team's block is *shorter*,
not *zeroed*. One `Context:` bit surviving on its own is normal and correct —
a team with a recruiting rank and nothing else prints exactly
`Context: Recr #12`.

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

`cfp.ts` also READS three tables it did not before, all for the AI digest and
none of them written by this feature: `ff_team_context` (the fantasy scout
cron's), `recruiting_teams` and `betting_lines` ⋈ `games`. All three go through
`softRows()` — a table that does not exist in this database logs
`[cfp] <table> unreadable; the AI digest will omit it` and empties one map,
because `ff_team_context` in particular is created by the fantasy feature and
is in **no schema file in this repo**. A digest read must never be able to take
down a ranking.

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
    `poll_ranks.school`, `team_ratings.team`, `team_records.team`,
    `ff_team_context.team` and `recruiting_teams.team` are all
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
13. **`AI_DIGEST_TEAMS` has now been measured; `max_tokens: 2600` has not.**
    §7.2 has the numbers. The digest is 50 teams and ~10,400 tokens in the
    worst case, which leaves plenty of window — but whether 2,600 output tokens
    actually fit 25 `reason` sentences is still unverified. If the AI starts
    returning truncated JSON, that is the ceiling to raise; if the *prompt*
    ever needs to shrink, cut to 40 teams and do not thin a team's block.
14. **`ff_team_context` is not in any schema file in this repo, so its column
    names could not be verified against a `CREATE TABLE`.** They are taken from
    the INSERT in `routes/fantasyScout.ts` — `(season, team, sp_off_rating,
    sp_off_rank, pace, run_rate, talent, returning_ppa, returning_usage)` with
    `ON CONFLICT(season, team)` — and corroborated by three SELECTs in
    `routes/fantasy.ts`. That is strong evidence and not proof. The table is
    also **absent from a database built only from `schema.sql` +
    `cfp-schema.sql`**, which is why this read (and the other two digest reads)
    goes through `softRows()`: a missing table logs a warning, empties that one
    map and leaves the ranking untouched. **Check the first run's logs for
    `[cfp] ff_team_context unreadable` before concluding the field is working.**
15. **`ff_team_context.returning_ppa` is assumed to be a FRACTION (0.68), not a
    percentage.** `refreshTeamContext()` stores CFBD's `percentPPA` verbatim and
    the column is a bare `REAL`, so nothing enforces either. Both scales are
    accepted (`<= 1.5` is treated as a fraction, anything over 100 is
    discarded), which means the only value that can render wrong is a genuine
    1.4% — an impossible figure for a returning-production percentage. Confirm
    the scale on the first real run: a digest full of `RetProd 51%` is right,
    a digest full of `RetProd 1%` means the guess is inverted.
16. **`ff_team_context.talent` is assumed to be the 247-style composite** (a
    ~500-1000 number, higher = more talented), because that is what CFBD's
    `/talent` returns. Only its RANK is printed, so the scale does not matter —
    but the DIRECTION does. If talent ever turned out to be an inverted metric,
    every `Talent #n` in the digest would be exactly backwards. One glance at
    the first digest settles it: the blue bloods should be `Talent #1`-ish.
17. **`betting_lines.game_id` is assumed to equal `games.id` for the same
    game.** The column formally references `betting_games(id)` and
    `betting_games` mirrors `games` ids, so the market summary joins
    `games ⋈ betting_lines` directly to get the schedule context
    (`completed`, `week`, who is home) that `betting_games` does not carry.
    **Never observed in this database.** If the ids do not in fact line up, the
    join returns nothing and every team simply loses its `Mkt` bit — the
    silent-empty failure, not a wrong number. A digest where NO team has a
    `Mkt` bit in October is this, until proven otherwise.
18. **The spread's sign convention — negative = home favoured.** Documented in
    `routes/pickem.ts` (`0.5 - 0.026 * spread`) and taken on faith here.
    Getting it backwards would invert every market judgement in the prompt
    while looking perfectly plausible, so it is worth ten seconds against a
    real line: a heavy home favourite must print a NEGATIVE `avg`.
19. **Multiple providers per game are averaged into a consensus line.** Books
    disagree by half a point and picking one arbitrarily would make the number
    depend on which book was ingested first. If a provider ever files a spread
    with the opposite sign convention, the average silently splits the
    difference between two contradictory numbers. Worth one `SELECT provider,
    spread FROM betting_lines WHERE game_id = ?` on a lopsided game.
20. **"Remaining" means `completed = 0 AND week >= <the week being ranked>`.**
    A postponed game from an earlier week that never completed is therefore
    excluded, and a game in the current week that has not kicked off is
    included. Both are the intended readings of "remaining", but neither has
    been seen against real mid-week data.
21. **Recruiting rank is read for `recruiting_teams.year = season`** — the class
    that arrived FOR this season. If the ingest ever writes next season's class
    under the current year (signing day moves), the digest would quote a class
    that has not played a snap. Check in December.
22. **The AI nickname alias list is short and untested against a real model's
    output.** Whatever it drops shows up in `cfp_runs.detail.droppedUnmatched`
    — read that list after the first few runs and add what is genuinely
    ambiguous. Do not add anything that resolves ambiguously.
