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

import { scoreTeams, buildBracket, reasonDiversity, MIN_REASON_DIVERSITY, findDisagreements } from "../src/lib/cfp";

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
