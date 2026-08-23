/**
 * Tests for the CFP projection core.
 *
 * Two things are worth guarding here. First the 2026 seeding rule, because it
 * CHANGED and the old rule is what everyone remembers: byes now go to the four
 * highest-ranked teams overall, not to the top four conference champions. An
 * implementation that quietly reverts to the old rule produces a bracket that
 * looks entirely plausible and is wrong.
 *
 * Second the loss asymmetry, which is the model's most committee-like
 * behaviour: losing to the best team in the country should barely sting, and
 * losing to a bad team should hurt a lot. If those ever equalise the model
 * stops behaving like a committee and starts behaving like a computer poll.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  scoreTeams, buildBracket, reasonDiversity, MIN_REASON_DIVERSITY, findDisagreements,
  computePowerRatings, buildDigest, digestToText, buildAiPrompt, buildTeamContextIndex,
  summariseMarket, recentForm, headToHeadAmong, commonOpponents, buildComparisonText,
} from "../src/lib/cfp";

// --- fixtures --------------------------------------------------------------
const P4 = { ACC: "ACC", B1G: "Big Ten", B12: "Big 12", SEC: "SEC" };
const G6 = "Mountain West";

/** N teams spread across the Power Four plus a Group of Six block. */
function teamSet(n: number) {
  const confs = [P4.SEC, P4.B1G, P4.ACC, P4.B12, G6];
  return Array.from({ length: n }, (_, i) => ({
    school: `Team${String(i + 1).padStart(3, "0")}`,
    conference: confs[i % confs.length],
    preseasonRank: i < 25 ? i + 1 : null,
    sp: 30 - i * 0.4,
    fpi: 28 - i * 0.38,
  }));
}
const game = (week: number, home: string, hp: number, away: string, ap: number, neutral = false) =>
  ({ week, homeTeam: home, homePoints: hp, awayTeam: away, awayPoints: ap,
     completed: true, neutralSite: neutral });

// ===========================================================================
describe("buildBracket — 2026 rules", () => {
  const ranked = (schools: Array<[string, string]>) =>
    schools.map(([school, conference], i) => ({ rank: i + 1, school, conference }));

  test("byes go to the top four OVERALL, not to conference champions", () => {
    // The rule that changed for 2026. Seeds 1-4 here include a Group of Six
    // team; champions ranked 5th and lower must NOT be promoted past them.
    const r = buildBracket(ranked([
      ["Alpha", P4.SEC], ["Bravo", P4.B1G], ["Mountaineer", G6], ["Delta", P4.SEC],
      ["Echo", P4.ACC], ["Foxtrot", P4.B12], ["Golf", P4.B1G], ["Hotel", P4.SEC],
      ["India", P4.ACC], ["Juliet", P4.B12], ["Kilo", P4.SEC], ["Lima", P4.B1G],
      ["Mike", P4.ACC], ["November", P4.B12],
    ]));
    const byes = r.seeds.filter(s => s.bye).map(s => s.school);
    assert.equal(byes.length, 4);
    assert.deepEqual(byes, ["Alpha", "Bravo", "Mountaineer", "Delta"]);
    // The G6 team held a bye purely on ranking.
    assert.equal(r.seeds.find(s => s.school === "Mountaineer")?.seed, 3);
  });

  test("exactly five automatic bids: four Power Four champions and one Group of Six", () => {
    const r = buildBracket(ranked([
      ["Alpha", P4.SEC], ["Bravo", P4.SEC], ["Charlie", P4.B1G], ["Delta", P4.SEC],
      ["Echo", P4.B1G], ["Foxtrot", P4.ACC], ["Golf", P4.ACC], ["Hotel", P4.B12],
      ["India", P4.SEC], ["Juliet", P4.B1G], ["Kilo", P4.ACC], ["Lima", P4.B12],
      ["Mountaineer", G6], ["November", P4.SEC],
    ]));
    assert.equal(r.seeds.length, 12);
    assert.equal(r.seeds.filter(s => s.bid === "champ").length, 4);
    assert.equal(r.seeds.filter(s => s.bid === "g6").length, 1);
    assert.equal(r.seeds.filter(s => s.bid === "atlarge").length, 7);
  });

  test("the best Group of Six team is included even when ranked outside the top 12", () => {
    const rows = ranked([
      ["Alpha", P4.SEC], ["Bravo", P4.B1G], ["Charlie", P4.ACC], ["Delta", P4.B12],
      ["Echo", P4.SEC], ["Foxtrot", P4.B1G], ["Golf", P4.ACC], ["Hotel", P4.B12],
      ["India", P4.SEC], ["Juliet", P4.B1G], ["Kilo", P4.ACC], ["Lima", P4.B12],
      ["Mike", P4.SEC], ["November", P4.B1G], ["Mountaineer", G6],
    ]);
    const r = buildBracket(rows);
    const g6 = r.seeds.find(s => s.school === "Mountaineer");
    assert.ok(g6, "the Group of Six bid must be filled");
    assert.equal(g6.bid, "g6");
    // It takes the LAST seed available, not a seed matching its ranking.
    assert.equal(g6.seed, 12);
  });

  test("seeds are 1..12 with no duplicates and no repeated school", () => {
    const r = buildBracket(ranked(
      Array.from({ length: 20 }, (_, i) =>
        [`T${i}`, [P4.SEC, P4.B1G, P4.ACC, P4.B12, G6][i % 5]] as [string, string])
    ));
    assert.deepEqual(r.seeds.map(s => s.seed), [1,2,3,4,5,6,7,8,9,10,11,12]);
    assert.equal(new Set(r.seeds.map(s => s.school)).size, 12);
  });

  test("a school listed twice is seeded once", () => {
    const rows = ranked(Array.from({ length: 14 }, (_, i) =>
      [`T${i}`, [P4.SEC, P4.B1G, P4.ACC, P4.B12, G6][i % 5]] as [string, string]));
    rows.push({ rank: 15, school: "T0", conference: P4.SEC });
    const r = buildBracket(rows);
    assert.equal(r.seeds.filter(s => s.school === "T0").length, 1);
  });

  test("an empty ranking produces an empty bracket rather than throwing", () => {
    const r = buildBracket([]);
    assert.deepEqual(r.seeds, []);
  });
});

// ===========================================================================
describe("scoreTeams — committee behaviour", () => {
  test("preseason with no games ranks off the poll and says so", () => {
    const teams = teamSet(30);
    const r = scoreTeams({ season: 2026, week: 0, teams, games: [] });
    assert.equal(r.weeksPlayed, 0);
    assert.equal(r.top25.length, 25);
    assert.equal(r.top25[0].school, "Team001");
    assert.equal(r.top25[0].wins, 0);
    assert.equal(r.top25[0].sosRank, null, "nobody has a strength of schedule before playing");
    assert.match(r.top25[0].reason, /preseason|no games|not played|yet/i);
  });

  test("losing to a bad team costs far more than losing to the best team", () => {
    // Same margin, same week, opposite ends of the opponent scale.
    const teams = teamSet(120);
    const lostToBest = scoreTeams({
      season: 2026, week: 2, teams, weeksPlayed: 1,
      games: [game(1, "Team001", 24, "Team050", 20)],   // Team050 lost at #1
    });
    const lostToWorst = scoreTeams({
      season: 2026, week: 2, teams, weeksPlayed: 1,
      games: [game(1, "Team110", 24, "Team051", 20)],   // Team051 lost at #110
    });
    const a = lostToBest.teams.find(t => t.school === "Team050")!;
    const b = lostToWorst.teams.find(t => t.school === "Team051")!;
    // Team050 and Team051 start adjacent, so the gap is the penalty difference.
    assert.ok(a.score > b.score,
      `losing to the best team should cost less: ${a.score} vs ${b.score}`);
  });

  test("a bad loss costs several times what an elite loss costs", () => {
    // Direction alone is too weak a claim — it survives the penalty being
    // tuned almost flat. Pin the MAGNITUDE, because "losing to #1 barely
    // matters, losing to #110 is a catastrophe" is the behaviour that makes
    // this a committee model rather than a computer poll.
    //
    // Assert on the resume COMPONENT, not the total. A team that loses at #1
    // still gains strength-of-schedule credit for having played them — the
    // total score can rise on the back of a good loss, which is correct
    // committee behaviour and would mask the thing being measured here.
    const teams = teamSet(120);
    const resumeOf = (opponent: string) =>
      scoreTeams({
        season: 2026, week: 2, teams, weeksPlayed: 1,
        games: [game(1, opponent, 24, "Team050", 20)],
      }).teams.find(t => t.school === "Team050")!.components.resume;

    const elite = -resumeOf("Team001");    // lost at the best team in the country
    const bad = -resumeOf("Team110");      // lost at a bad one, same margin

    assert.ok(elite > 0 && bad > 0, "both losses must carry a penalty");
    assert.ok(
      bad > elite * 2.5,
      `a bad loss should cost far more: ${bad.toFixed(2)} vs ${elite.toFixed(2)}`
    );
  });

  test("beating a good team on the road is worth more than beating a bad team at home", () => {
    const teams = teamSet(120);
    const r = scoreTeams({
      season: 2026, week: 2, teams, weeksPlayed: 1,
      games: [
        game(1, "Team007", 20, "Team060", 27),   // Team060 won ON THE ROAD at #7
        game(1, "Team061", 41, "Team100", 10),   // Team061 won at home over #100
      ],
    });
    const road = r.teams.find(t => t.school === "Team060")!;
    const home = r.teams.find(t => t.school === "Team061")!;
    assert.ok(road.score > home.score,
      `quality road win should outrank a soft home win: ${road.score} vs ${home.score}`);
  });

  test("margin is capped — a 70-point win is not worth more than a comfortable one", () => {
    const teams = teamSet(120);
    const run = (hp: number, ap: number) => {
      const r = scoreTeams({
        season: 2026, week: 2, teams, weeksPlayed: 1,
        games: [game(1, "Team040", hp, "Team041", ap)],
      });
      return r.teams.find(t => t.school === "Team040")!.score;
    };
    const blowout = run(70, 0);
    const capped = run(28, 7);   // 21, exactly the cap
    assert.equal(blowout, capped, "margin credit must stop at the cap");
  });

  test("every ranked team carries a human-readable reason", () => {
    const teams = teamSet(60);
    const r = scoreTeams({
      season: 2026, week: 3, teams, weeksPlayed: 2,
      games: [game(1, "Team001", 31, "Team020", 17), game(2, "Team002", 14, "Team030", 21)],
    });
    for (const t of r.top25) {
      assert.equal(typeof t.reason, "string");
      assert.ok(t.reason.length > 0, `${t.school} has no reason text`);
    }
  });

  test("delta is null in week one and a number once there is a previous week", () => {
    const teams = teamSet(30);
    const first = scoreTeams({ season: 2026, week: 1, teams, games: [] });
    assert.equal(first.top25[0].delta, null);

    const prev = first.teams.map(t => ({ school: t.school, rank: t.rank }));
    const second = scoreTeams({ season: 2026, week: 2, teams, games: [], previous: prev });
    assert.equal(typeof second.top25[0].delta, "number");
  });

  test("handles an empty league without throwing", () => {
    const r = scoreTeams({ season: 2026, week: 0, teams: [], games: [] });
    assert.deepEqual(r.teams, []);
    assert.deepEqual(r.top25, []);
  });
});

// ===========================================================================
describe("reasonDiversity — AI reason quality", () => {
  test("catches the filler failure: the same sentence about many teams", () => {
    // This is the real thing that happened. Valid JSON, correct ranks, and
    // "High SP+ rating and strong returning talent" about eight teams.
    const rows = ["Ohio State","Oregon","Georgia","Texas","Indiana","Miami","Alabama","USC"]
      .map(school => ({ school, reason: "High SP+ rating and strong returning talent." }));
    const d = reasonDiversity(rows);
    assert.equal(d.total, 8);
    assert.equal(d.distinct, 1);
    assert.ok(d.ratio < MIN_REASON_DIVERSITY, "eight identical reasons must fail the bar");
    assert.ok(d.repeated.length >= 1);
  });

  test("numbers alone do not make a sentence distinct", () => {
    // "SP+ 3rd, elite defence" and "SP+ 7th, elite defence" are the same
    // sentence with a different number in it. As writing, that is one idea.
    const d = reasonDiversity([
      { school: "A", reason: "SP+ 3rd, elite defence." },
      { school: "B", reason: "SP+ 7th, elite defence." },
      { school: "C", reason: "SP+ 11th, elite defence." },
    ]);
    assert.equal(d.distinct, 1, "digits are stripped before comparing");
    assert.ok(d.ratio < MIN_REASON_DIVERSITY);
  });

  test("genuinely varied reasons pass", () => {
    const d = reasonDiversity([
      { school: "A", reason: "SP+ 3rd but FPI only 19th — the ratings disagree." },
      { school: "B", reason: "Toughest schedule played, SoS 4th, and the loss came at #1." },
      { school: "C", reason: "Undefeated but has not left home yet." },
      { school: "D", reason: "Two wins over ranked opponents in three weeks." },
    ]);
    assert.equal(d.distinct, 4);
    assert.equal(d.ratio, 1);
    assert.deepEqual(d.repeated, []);
  });

  test("empty and missing reasons do not crash or inflate the score", () => {
    assert.equal(reasonDiversity([]).ratio, 1);
    const d = reasonDiversity([
      { school: "A", reason: "" }, { school: "B", reason: null }, { school: "C" },
      { school: "D", reason: "A real and specific sentence about SoS." },
    ]);
    assert.equal(d.total, 1, "blank reasons are not counted as content");
  });
});

// ===========================================================================
describe("findDisagreements", () => {
  const rank = (list: string[]) => list.map((school, i) => ({ school, rank: i + 1, reason: `r${i}` }));

  test("only counts teams BOTH sides ranked", () => {
    // A team on one list and not the other is a shorter list, not a dispute.
    const model = rank(["A", "B", "C", "D", "E", "F", "G", "H"]);
    const ai = rank(["A", "B", "C", "D", "E", "F", "G", "Z"]);
    const d = findDisagreements(model, ai);
    assert.ok(!d.some(x => x.school === "H" || x.school === "Z"));
  });

  test("ignores gaps below the threshold and sorts biggest first", () => {
    const model = rank(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"]);
    const ai = rank(["A", "C", "B", "J", "E", "F", "G", "H", "I", "D"]);
    const d = findDisagreements(model, ai);
    // B and C moved one place — not a disagreement. D and J moved six.
    assert.ok(!d.some(x => x.school === "B" || x.school === "C"));
    assert.equal(d[0].gap, 6);
    for (let i = 1; i < d.length; i++) assert.ok(d[i - 1].gap >= d[i].gap, "must be sorted by gap");
  });

  test("favors names the side that thinks MORE of the team", () => {
    const model = rank(["A", "B", "C", "D", "E", "F"]);
    const ai = rank(["F", "B", "C", "D", "E", "A"]);
    const d = findDisagreements(model, ai);
    assert.equal(d.find(x => x.school === "A")!.favors, "model", "model had A first");
    assert.equal(d.find(x => x.school === "F")!.favors, "ai", "AI had F first");
  });

  test("carries both sides' reasoning through for the prompt", () => {
    const model = [{ school: "A", rank: 1, reason: "model says so" }];
    const ai = [{ school: "A", rank: 9, reason: "ai says otherwise" }];
    const d = findDisagreements(model, ai);
    assert.equal(d[0].modelReason, "model says so");
    assert.equal(d[0].aiReason, "ai says otherwise");
  });

  test("two identical rankings produce nothing to argue about", () => {
    const list = rank(["A", "B", "C", "D", "E"]);
    assert.deepEqual(findDisagreements(list, list), []);
  });
});

// ===========================================================================
// What the AI is SHOWN. None of this touches a ranking — every test below is
// about the prompt, and the failure mode they all guard is the same one: a
// field we do not have rendering as a number the model believes.
// ===========================================================================

/** A DigestTeam with nothing but the old fields. Every new field absent. */
const digestTeam = (over: Partial<any> = {}): any => ({
  school: "Alabama", conference: "SEC", wins: 9, losses: 1,
  sosRank: 12, sp: 21.4, spRank: 6, fpi: 19.8, fpiRank: 7,
  talentRank: null, returningPpa: null, returningUsage: null,
  recruitRank: null, market: null, form: null,
  results: ["W 34-17 at Missouri", "L 24-27 vs Vanderbilt"],
  ...over,
});

/** A TeamGame, fully formed, from one team's point of view. */
const tg = (week: number, opponent: string, pf: number, pa: number,
            site: "home" | "away" | "neutral" = "home"): any => ({
  week, opponent, oppRank: 40, oppPct: 60, won: pf > pa,
  pointsFor: pf, pointsAgainst: pa, margin: Math.abs(pf - pa),
  site, conferenceGame: false, value: 0,
});

describe("digestToText — missing data must render as ABSENT, never as zero", () => {
  test("a team with no context row prints NO context line at all", () => {
    const text = digestToText([digestTeam()]);
    assert.ok(!text.includes("Context:"), "no context line for a team we know nothing extra about");
    // The specific failure that would mislead the model: a fabricated zero.
    for (const ghost of ["Talent #0", "Recr #0", "RetProd 0%", "Mkt fav 0/0", "L3 0-0", "N/A"]) {
      assert.ok(!text.includes(ghost), `must never print "${ghost}"`);
    }
    assert.deepEqual(text.split("\n").length, 2, "head line and results line, nothing else");
  });

  test("each field appears only when it is present, independently of the others", () => {
    const only = digestToText([digestTeam({ recruitRank: 12 })]);
    assert.ok(only.includes("Context: Recr #12"));
    assert.ok(!only.includes("Talent"), "no talent rank was supplied");
    assert.ok(!only.includes("RetProd"), "no returning production was supplied");
    assert.ok(!only.includes("Mkt"), "no betting lines were supplied");
    assert.ok(!only.includes("L3"), "no form was supplied");
  });

  test("returning production degrades to whichever half exists", () => {
    assert.ok(digestToText([digestTeam({ returningPpa: 68, returningUsage: 61 })])
      .includes("RetProd 68%/61%"));
    assert.ok(digestToText([digestTeam({ returningPpa: 68 })]).includes("RetProd 68% PPA"));
    assert.ok(digestToText([digestTeam({ returningUsage: 61 })]).includes("RetProd 61% usage"));
  });

  test("a fully populated team renders one compact context line", () => {
    const text = digestToText([digestTeam({
      talentRank: 4, returningPpa: 68, returningUsage: 61, recruitRank: 12,
      market: { games: 9, favored: 7, avgSpread: -8.4 },
      form: { window: 3, wins: 3, losses: 0, marginAvg: 18.7, seasonMarginAvg: 11.2 },
    })]);
    const line = text.split("\n").find(l => l.startsWith("Context: "))!;
    assert.ok(line.includes("RetProd 68%/61%"));
    assert.ok(line.includes("Talent #4"));
    assert.ok(line.includes("Recr #12"));
    assert.ok(line.includes("Mkt fav 7/9 rem, avg -8.4"));
    assert.ok(line.includes("L3 3-0 +18.7/g vs +11.2 season"));
    assert.equal(text.split("\n").length, 3, "head, context, results — three lines per team");
  });

  test("directional numbers always carry a sign", () => {
    // "8.4" without a sign is "favoured by 8.4" to one reader and the reverse
    // to the next, which is the whole point of printing it.
    const text = digestToText([digestTeam({
      market: { games: 4, favored: 1, avgSpread: 3.5 },
      form: { window: 3, wins: 1, losses: 2, marginAvg: -6, seasonMarginAvg: 2 },
    })]);
    assert.ok(text.includes("avg +3.5"), "an underdog's average spread is positive and says so");
    assert.ok(text.includes("L3 1-2 -6.0/g vs +2.0 season"));
  });
});

describe("buildTeamContextIndex — talent rank and percentages", () => {
  test("ranks only teams that HAVE a talent figure; a missing row is not a bad roster", () => {
    const idx = buildTeamContextIndex([
      { team: "A", talent: 900 }, { team: "B", talent: 950 },
      { team: "C" }, { team: "D", talent: 0 },
    ]);
    assert.equal(idx.get("B")!.talentRank, 1);
    assert.equal(idx.get("A")!.talentRank, 2);
    assert.equal(idx.get("C")!.talentRank, null, "no figure means no rank, not last place");
    assert.equal(idx.get("D")!.talentRank, null, "a zero composite is a bad row, not a bad roster");
  });

  test("accepts returning production as a fraction or a percentage", () => {
    const idx = buildTeamContextIndex([
      { team: "A", returning_ppa: 0.68, returning_usage: 0.61 },
      { team: "B", returning_ppa: 68, returning_usage: 61 },
    ]);
    assert.equal(idx.get("A")!.returningPpa, 68);
    assert.equal(idx.get("B")!.returningPpa, 68);
    assert.equal(idx.get("A")!.returningUsage, 61);
  });

  test("zero, null and out-of-range returning production all become null", () => {
    const idx = buildTeamContextIndex([
      { team: "A", returning_ppa: 0 }, { team: "B", returning_ppa: null },
      { team: "C", returning_ppa: 250 }, { team: "D", returning_ppa: "" },
    ]);
    for (const t of ["A", "B", "C", "D"]) {
      assert.equal(idx.get(t)!.returningPpa, null, `${t} must not report a returning-production figure`);
    }
  });
});

describe("summariseMarket — the home-team sign convention", () => {
  test("negative spread favours the HOME team, and flips for the road team", () => {
    const m = summariseMarket([{ homeTeam: "A", awayTeam: "B", spread: -10 }]);
    assert.deepEqual(m.get("A"), { games: 1, favored: 1, avgSpread: -10 });
    assert.deepEqual(m.get("B"), { games: 1, favored: 0, avgSpread: 10 });
  });

  test("counts favourites and averages across a team's remaining games", () => {
    const m = summariseMarket([
      { homeTeam: "A", awayTeam: "X", spread: -14 },   // A favoured by 14
      { homeTeam: "Y", awayTeam: "A", spread: 7 },     // A favoured by 7 on the road
      { homeTeam: "A", awayTeam: "Z", spread: 3 },     // A a 3-point underdog at home
    ]);
    assert.equal(m.get("A")!.games, 3);
    assert.equal(m.get("A")!.favored, 2);
    assert.equal(m.get("A")!.avgSpread, -6);           // (-14 + -7 + 3) / 3
  });

  test("a pick'em is a real line and a favourite of neither side", () => {
    const m = summariseMarket([{ homeTeam: "A", awayTeam: "B", spread: 0 }]);
    assert.equal(m.get("A")!.games, 1);
    assert.equal(m.get("A")!.favored, 0);
    assert.equal(m.get("B")!.favored, 0);
  });

  test("a game with no line is not a game, and a team with no lines is not in the map", () => {
    const m = summariseMarket([
      { homeTeam: "A", awayTeam: "B", spread: null },
      { homeTeam: "A", awayTeam: "C", spread: -6 },
    ]);
    assert.equal(m.get("A")!.games, 1, "the unpriced game must not count toward the total");
    assert.equal(m.has("B"), false, "a team whose only game has no line says nothing");
  });
});

describe("recentForm — a trend, or nothing", () => {
  test("null while the last three games ARE the season", () => {
    const gs = [tg(1, "X", 30, 10), tg(2, "Y", 20, 17), tg(3, "Z", 14, 21)];
    assert.equal(recentForm(gs), null, "printing the same number twice invents a comparison");
    assert.equal(recentForm([]), null);
  });

  test("last three against the season, both signed from this team's side", () => {
    const gs = [
      tg(1, "V", 10, 30),   // -20
      tg(2, "W", 20, 30),   // -10
      tg(3, "X", 30, 20),   // +10
      tg(4, "Y", 40, 20),   // +20
      tg(5, "Z", 30, 15),   // +15
    ];
    const f = recentForm(gs)!;
    assert.equal(f.window, 3);
    assert.equal(f.wins, 3);
    assert.equal(f.losses, 0);
    assert.equal(f.marginAvg, 15);          // (10 + 20 + 15) / 3
    assert.equal(f.seasonMarginAvg, 3);     // (-20 -10 +10 +20 +15) / 5
  });

  test("takes the LAST three by week, whatever order the games arrive in", () => {
    const gs = [tg(5, "Z", 30, 15), tg(1, "V", 10, 30), tg(4, "Y", 40, 20),
                tg(2, "W", 20, 30), tg(3, "X", 30, 20)];
    assert.equal(recentForm(gs)!.marginAvg, 15);
  });
});

describe("head-to-head and common opponents — the explain prompt only", () => {
  const games = [
    { week: 3, homeTeam: "Georgia", awayTeam: "Alabama", homePoints: 24, awayPoints: 27, completed: true },
    { week: 5, homeTeam: "Alabama", awayTeam: "Auburn", homePoints: 31, awayPoints: 20, completed: true },
    { week: 6, homeTeam: "Auburn", awayTeam: "Georgia", homePoints: 27, awayPoints: 24, completed: true },
    { week: 7, homeTeam: "Texas", awayTeam: "Baylor", homePoints: 40, awayPoints: 3, completed: true },
  ];

  test("finds only games between teams in the set", () => {
    const h = headToHeadAmong(["Alabama", "Georgia", "Texas"], games);
    assert.equal(h.length, 1);
    assert.deepEqual(
      { w: h[0].winner, l: h[0].loser, pf: h[0].winnerPoints, pa: h[0].loserPoints, site: h[0].site },
      { w: "Alabama", l: "Georgia", pf: 27, pa: 24, site: "away" },
      "site is from the WINNER's point of view — Alabama won at Georgia",
    );
  });

  test("a set with no shared game produces nothing, not a guess", () => {
    assert.deepEqual(headToHeadAmong(["Texas", "Alabama"], games), []);
    assert.deepEqual(headToHeadAmong(["Alabama"], games), []);
  });

  test("common opponents intersect, most recent meeting wins, limit respected", () => {
    const bama = [tg(5, "Auburn", 31, 20), tg(8, "Kentucky", 20, 17)];
    const uga = [tg(6, "Auburn", 24, 27, "away"), tg(9, "Florida", 30, 3)];
    const c = commonOpponents(bama, uga);
    assert.equal(c.length, 1);
    assert.equal(c[0].opponent, "Auburn");
    assert.equal(c[0].a.won, true);
    assert.equal(c[0].b.won, false);

    const rematch = commonOpponents(
      [tg(2, "Auburn", 10, 30), tg(13, "Auburn", 35, 7)],
      [tg(6, "Auburn", 24, 27)],
    );
    assert.equal(rematch[0].a.week, 13, "the most recent meeting describes the team as it is now");

    const many = commonOpponents(
      [tg(1, "P", 1, 0), tg(2, "Q", 1, 0), tg(3, "R", 1, 0), tg(4, "S", 1, 0)],
      [tg(1, "P", 1, 0), tg(2, "Q", 1, 0), tg(3, "R", 1, 0), tg(4, "S", 1, 0)],
    );
    assert.equal(many.length, 3, "capped per pair");
  });

  test("buildComparisonText says nothing when there is nothing to say", () => {
    assert.equal(buildComparisonText(["Texas", "Baylor"], [], new Map()), "",
      "an empty heading would invite the model to invent entries under it");
  });

  test("buildComparisonText carries both sides of every shared opponent", () => {
    const byTeam = new Map<string, any[]>([
      ["Alabama", [tg(5, "Auburn", 31, 20)]],
      ["Georgia", [tg(6, "Auburn", 24, 27, "away")]],
    ]);
    const text = buildComparisonText(["Alabama", "Georgia"], games, byTeam);
    assert.ok(text.includes("Alabama beat Georgia 27-24, week 3 (at Georgia)"));
    assert.ok(text.includes("Auburn — Alabama W 31-20 (home), Georgia L 24-27 (away)"));
  });
});

describe("buildDigest / buildAiPrompt — wiring and the legend", () => {
  const teams = teamSet(6);
  const games = [
    game(1, "Team001", 31, "Team002", 20), game(2, "Team003", 17, "Team001", 24),
    game(3, "Team001", 28, "Team004", 21), game(4, "Team005", 10, "Team001", 38),
  ];
  const scored = scoreTeams({ season: 2026, week: 4, teams, games });
  const power = computePowerRatings(teams, 4);

  test("a team present in none of the extra tables gets nulls, not zeros", () => {
    const d = buildDigest(scored, teams, games, power, {});
    const t = d.find(x => x.school === "Team001")!;
    assert.deepEqual(
      [t.talentRank, t.returningPpa, t.returningUsage, t.recruitRank, t.market],
      [null, null, null, null, null],
    );
    assert.ok(!digestToText(d).includes("Talent"), "and nothing about talent reaches the prompt");
  });

  test("extras are joined by exact school name", () => {
    const d = buildDigest(scored, teams, games, power, {
      context: buildTeamContextIndex([{ team: "Team001", talent: 900, returning_ppa: 0.7 }]),
      recruiting: new Map([["Team001", 12]]),
      market: summariseMarket([{ homeTeam: "Team001", awayTeam: "Team002", spread: -9 }]),
    });
    const t = d.find(x => x.school === "Team001")!;
    assert.equal(t.talentRank, 1);
    assert.equal(t.returningPpa, 70);
    assert.equal(t.recruitRank, 12);
    assert.equal(t.market!.favored, 1);
    // ...and a team absent from all three still says nothing. (Team002 is the
    // other side of that betting line, so it legitimately HAS a market view —
    // Team006 is in none of the three tables at all.)
    const other = d.find(x => x.school === "Team006")!;
    assert.deepEqual([other.talentRank, other.recruitRank, other.market], [null, null, null]);
    assert.equal(d.find(x => x.school === "Team002")!.market!.favored, 0,
      "the road side of the same line is the underdog, not a missing row");
  });

  test("the legend explains only the fields the digest actually contains", () => {
    // Two games: too few for a last-three trend, and no extras loaded, so this
    // digest carries no Context line anywhere and must carry no legend either.
    const short = games.slice(0, 2);
    const bare = buildAiPrompt(2026, 2, 2, digestToText(buildDigest(
      scoreTeams({ season: 2026, week: 2, teams, games: short }), teams, short,
      computePowerRatings(teams, 2), {})));
    assert.ok(!bare.includes("Context:"), "nothing to explain");
    assert.ok(!bare.includes("In the Context line:"), "no legend when there is no context to explain");
    assert.ok(!bare.includes("RetProd"), "never teach the model a field it will not find");

    const rich = buildAiPrompt(2026, 4, 4, digestToText(buildDigest(scored, teams, games, power, {
      recruiting: new Map([["Team001", 12]]),
    })));
    assert.ok(rich.includes("Recr #n = national rank"));
    assert.ok(!rich.includes("Mkt fav x/y"), "no market in this digest, so no market legend");
    assert.ok(rich.includes("A missing field means we do not know it"));
  });
});
