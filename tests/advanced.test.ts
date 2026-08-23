import test from "node:test";
import assert from "node:assert/strict";
import {
  pick, mapAdvSeason, mapAdvGame, coverage, toPercentiles,
} from "../src/lib/advanced";
import {
  defenseStrengthPct, opponentMultiplier, adjustedPpg, ADJ_SPAN,
} from "../src/lib/scoutAdjusted";
import { advScaleFactors, advOnSpScale, computePowerRatings } from "../src/lib/cfp";

// ---------------------------------------------------------------------------
// pick() — the tolerance that stops a CFBD rename from nulling a whole row
// ---------------------------------------------------------------------------
test("pick", async (t) => {
  await t.test("resolves a nested dot path", () => {
    assert.equal(pick({ offense: { ppa: 0.31 } }, "offense.ppa"), 0.31);
  });

  await t.test("falls through to the second path when the first is absent", () => {
    assert.equal(pick({ offense: { success_rate: 0.45 } }, "offense.successRate", "offense.success_rate"), 0.45);
  });

  await t.test("prefers the first path when both exist", () => {
    const row = { offense: { successRate: 0.5, success_rate: 0.1 } };
    assert.equal(pick(row, "offense.successRate", "offense.success_rate"), 0.5);
  });

  await t.test("coerces numeric strings, because CFBD sometimes sends them", () => {
    assert.equal(pick({ a: { b: "12.5" } }, "a.b"), 12.5);
  });

  await t.test("returns null rather than throwing when the path runs off the object", () => {
    assert.equal(pick({ offense: null }, "offense.ppa.deeper"), null);
    assert.equal(pick(undefined, "offense.ppa"), null);
    assert.equal(pick({}, "nope.nope"), null);
  });

  await t.test("treats non-finite values as absent", () => {
    assert.equal(pick({ a: NaN }, "a"), null);
    assert.equal(pick({ a: "" }, "a"), null);
    assert.equal(pick({ a: "abc" }, "a"), null);
  });

  await t.test("keeps a legitimate zero", () => {
    // A team really can have 0.0 PPA. If this ever returns null, every average
    // built on top of it silently shifts.
    assert.equal(pick({ a: 0 }, "a"), 0);
  });
});

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------
const SEASON_ROW = {
  team: "Alabama",
  conference: "SEC",
  offense: {
    ppa: 0.34, successRate: 0.49, explosiveness: 1.31, lineYards: 3.1,
    plays: 780, drives: 130,
    rushingPlays: { ppa: 0.21 }, passingPlays: { ppa: 0.44 },
  },
  defense: {
    ppa: 0.09, successRate: 0.36, explosiveness: 1.02, lineYards: 2.4,
    plays: 760, drives: 129, havoc: { total: 0.21 },
    rushingPlays: { ppa: 0.02 }, passingPlays: { ppa: 0.15 },
  },
};

test("mapAdvSeason", async (t) => {
  await t.test("maps every documented field", () => {
    const r = mapAdvSeason(SEASON_ROW)!;
    assert.equal(r.team, "Alabama");
    assert.equal(r.conference, "SEC");
    assert.equal(r.off_ppa, 0.34);
    assert.equal(r.off_success_rate, 0.49);
    assert.equal(r.off_explosiveness, 1.31);
    assert.equal(r.off_line_yards, 3.1);
    assert.equal(r.off_rush_ppa, 0.21);
    assert.equal(r.off_pass_ppa, 0.44);
    assert.equal(r.off_plays, 780);
    assert.equal(r.off_drives, 130);
    assert.equal(r.def_ppa, 0.09);
    assert.equal(r.def_success_rate, 0.36);
    assert.equal(r.def_havoc, 0.21);
    assert.equal(r.def_rush_ppa, 0.02);
    assert.equal(r.def_pass_ppa, 0.15);
  });

  await t.test("survives a snake_case rename with the values intact", () => {
    const r = mapAdvSeason({
      team: "Toledo",
      offense: { ppa: 0.2, success_rate: 0.41, line_yards: 2.9, rushing_plays: { ppa: 0.11 } },
      defense: { ppa: 0.15, havocTotal: 0.18 },
    })!;
    assert.equal(r.off_success_rate, 0.41);
    assert.equal(r.off_line_yards, 2.9);
    assert.equal(r.off_rush_ppa, 0.11);
    assert.equal(r.def_havoc, 0.18);
  });

  await t.test("nulls only the unknown field, never the row", () => {
    const r = mapAdvSeason({ team: "Akron", offense: { ppa: 0.1 }, defense: { mystery: 5 } })!;
    assert.equal(r.team, "Akron");
    assert.equal(r.off_ppa, 0.1);
    assert.equal(r.def_ppa, null);
    assert.equal(r.def_havoc, null);
  });

  await t.test("drops a row with no usable team name", () => {
    assert.equal(mapAdvSeason({ offense: { ppa: 1 } }), null);
    assert.equal(mapAdvSeason({ team: "   " }), null);
    assert.equal(mapAdvSeason(null), null);
  });

  await t.test("accepts school as an alias for team", () => {
    assert.equal(mapAdvSeason({ school: "Iowa" })!.team, "Iowa");
  });
});

test("mapAdvGame", async (t) => {
  await t.test("maps the /ppa/games shape", () => {
    const r = mapAdvGame({
      week: 4, team: "Texas", opponent: "Oklahoma",
      offense: { overall: 0.4, rushing: 0.2, passing: 0.55 },
      defense: { overall: 0.05, rushing: -0.02, passing: 0.12 },
    })!;
    assert.equal(r.week, 4);
    assert.equal(r.team, "Texas");
    assert.equal(r.opponent, "Oklahoma");
    assert.equal(r.off_ppa, 0.4);
    assert.equal(r.def_pass_ppa, 0.12);
    assert.equal(r.def_rush_ppa, -0.02);
  });

  await t.test("requires a week — a row without one cannot be keyed", () => {
    assert.equal(mapAdvGame({ team: "Texas", offense: { overall: 0.4 } }), null);
  });
});

test("coverage reports the fraction of fields that actually mapped", () => {
  const full = mapAdvSeason(SEASON_ROW)!;
  assert.equal(coverage([full]), 1);

  const half = { team: "X", conference: null, off_ppa: 1, def_ppa: null };
  // team/conference are excluded from the denominator, leaving 2 fields, 1 filled.
  assert.equal(coverage([half as any]), 0.5);
  assert.equal(coverage([]), 0);
});

// ---------------------------------------------------------------------------
// Percentiles
// ---------------------------------------------------------------------------
test("toPercentiles", async (t) => {
  await t.test("spans 0..100 with the lowest value at 0", () => {
    const p = toPercentiles(new Map([["a", 1], ["b", 2], ["c", 3]]));
    assert.equal(p.get("a"), 0);
    assert.equal(p.get("b"), 50);
    assert.equal(p.get("c"), 100);
  });

  await t.test("gives ties the same percentile", () => {
    const p = toPercentiles(new Map([["a", 5], ["b", 5], ["c", 9]]));
    assert.equal(p.get("a"), p.get("b"));
    assert.ok((p.get("c") as number) > (p.get("a") as number));
  });

  await t.test("skips nulls and refuses to rank a field of one", () => {
    const p = toPercentiles(new Map([["a", 1], ["b", null]]));
    assert.equal(p.size, 0);
    assert.equal(p.has("b"), false);
  });
});

// ---------------------------------------------------------------------------
// Defensive sign convention — the one that would be invisible if wrong
// ---------------------------------------------------------------------------
test("defenseStrengthPct", async (t) => {
  await t.test("ranks the LOWEST points-allowed defence as the strongest", () => {
    // def_ppa is points ALLOWED per play: Georgia is the best defence here.
    const pct = defenseStrengthPct(new Map([
      ["Georgia", 0.02],
      ["Purdue", 0.31],
      ["Kansas", 0.18],
    ]));
    assert.equal(pct.get("Georgia"), 100);
    assert.equal(pct.get("Kansas"), 50);
    assert.equal(pct.get("Purdue"), 0);
  });

  await t.test("handles negative points-allowed, which elite defences post", () => {
    const pct = defenseStrengthPct(new Map([["A", -0.10], ["B", 0.05], ["C", 0.30]]));
    assert.equal(pct.get("A"), 100);
    assert.equal(pct.get("C"), 0);
  });
});

test("opponentMultiplier", async (t) => {
  await t.test("is exactly 1 for an unknown opponent", () => {
    assert.equal(opponentMultiplier(null), 1);
    assert.equal(opponentMultiplier(undefined), 1);
    assert.equal(opponentMultiplier(NaN), 1);
  });

  // Binary floating point cannot represent 1.2 exactly, so these compare
  // within a tolerance far tighter than any adjustment we would ever notice.
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);

  await t.test("spans exactly 1±ADJ_SPAN across the field", () => {
    near(opponentMultiplier(100), 1 + ADJ_SPAN);
    near(opponentMultiplier(0), 1 - ADJ_SPAN);
    near(opponentMultiplier(50), 1);
  });

  await t.test("clamps out-of-range input instead of extrapolating", () => {
    near(opponentMultiplier(140), 1 + ADJ_SPAN);
    near(opponentMultiplier(-20), 1 - ADJ_SPAN);
  });
});

test("adjustedPpg", async (t) => {
  const pct = new Map([["Georgia", 100], ["Kansas", 0], ["Iowa", 50]]);

  await t.test("credits production against a top defence by the full span", () => {
    const r = adjustedPpg(
      [{ player_id: "1", team: "X", opponent: "Georgia", fpts: 20 }],
      pct,
    );
    assert.equal(r.ppg, 20);
    // 20 * 1.2 = 24 exactly. Asserting the magnitude, not just the direction:
    // a test that only checked adj > raw would survive shrinking ADJ_SPAN to
    // 0.001 and report a working adjustment that does nothing.
    assert.equal(r.adjPpg, 24);
    assert.equal(r.adjDelta, 4);
    assert.equal(r.oppDefPctAvg, 100);
  });

  await t.test("discounts production against the worst defence by the full span", () => {
    const r = adjustedPpg([{ player_id: "1", team: "X", opponent: "Kansas", fpts: 20 }], pct);
    assert.equal(r.adjPpg, 16);
    assert.equal(r.adjDelta, -4);
  });

  await t.test("leaves an average schedule untouched", () => {
    const r = adjustedPpg([{ player_id: "1", team: "X", opponent: "Iowa", fpts: 20 }], pct);
    assert.equal(r.adjPpg, 20);
    assert.equal(r.adjDelta, 0);
  });

  await t.test("treats an unrated opponent as itself, not as average", () => {
    const r = adjustedPpg([
      { player_id: "1", team: "X", opponent: "Chattanooga", fpts: 30 },
      { player_id: "1", team: "X", opponent: "Georgia", fpts: 10 },
    ], pct);
    assert.equal(r.games, 2);
    assert.equal(r.gamesRated, 1);          // only Georgia is rated
    assert.equal(r.ppg, 20);                // (30 + 10) / 2
    assert.equal(r.adjPpg, 21);             // (30*1.0 + 10*1.2) / 2
    assert.equal(r.oppDefPctAvg, 100);      // averaged over RATED games only
  });

  await t.test("does not count a missed game as a zero", () => {
    const r = adjustedPpg([
      { player_id: "1", team: "X", opponent: "Iowa", fpts: 20 },
      { player_id: "1", team: "X", opponent: "Iowa", fpts: null },
    ], pct);
    assert.equal(r.games, 1);
    assert.equal(r.ppg, 20);
  });

  await t.test("returns nulls, not zeros, for a player who never played", () => {
    const r = adjustedPpg([], pct);
    assert.equal(r.games, 0);
    assert.equal(r.ppg, null);
    assert.equal(r.adjPpg, null);
    assert.equal(r.adjDelta, null);
  });
});

// ---------------------------------------------------------------------------
// CFP: putting PPA on the SP+ scale before blending
// ---------------------------------------------------------------------------
function field(n: number, fn: (i: number) => any) {
  return Array.from({ length: n }, (_, i) => fn(i));
}

test("advScaleFactors", async (t) => {
  await t.test("returns null below the minimum sample, so the blend falls back", () => {
    const few = field(5, i => ({ school: `T${i}`, conference: "X", sp: i, advNet: i / 100 }));
    assert.equal(advScaleFactors(few), null);
  });

  await t.test("returns null when the metric separates nobody", () => {
    const flat = field(40, i => ({ school: `T${i}`, conference: "X", sp: i, advNet: 0.2 }));
    assert.equal(advScaleFactors(flat), null);
  });

  await t.test("reports the two distributions it will map between", () => {
    const teams = field(40, i => ({ school: `T${i}`, conference: "X", sp: i, advNet: i / 100 }));
    const s = advScaleFactors(teams)!;
    assert.equal(Math.round(s.spMean * 100) / 100, 19.5);
    assert.equal(Math.round(s.advMean * 1000) / 1000, 0.195);
    assert.ok(s.spSd > 0 && s.advSd > 0);
  });
});

test("advOnSpScale", async (t) => {
  const teams = field(40, i => ({ school: `T${i}`, conference: "X", sp: i, advNet: i / 100 }));
  const scale = advScaleFactors(teams)!;

  await t.test("maps the mean of one distribution onto the mean of the other", () => {
    assert.ok(Math.abs((advOnSpScale(scale.advMean, scale) as number) - scale.spMean) < 1e-9);
  });

  await t.test("maps one standard deviation onto one standard deviation", () => {
    const oneUp = advOnSpScale(scale.advMean + scale.advSd, scale) as number;
    assert.ok(Math.abs(oneUp - (scale.spMean + scale.spSd)) < 1e-9);
  });

  await t.test("is null-safe in both arguments", () => {
    assert.equal(advOnSpScale(null, scale), null);
    assert.equal(advOnSpScale(0.3, null), null);
  });
});

test("computePowerRatings with adjusted efficiency", async (t) => {
  // Baseline: SP+, FPI and adjusted efficiency all agree, ascending with i.
  // Perfect ANTI-correlation would be useless here — reversing a monotonic
  // series and blending it back leaves the order untouched, which is exactly
  // the trap that made the first version of this test pass while asserting
  // nothing. So the disagreement below is targeted at two teams instead.
  const agree = field(40, i => ({
    school: `T${String(i).padStart(2, "0")}`,
    conference: "X",
    sp: i,
    fpi: i,
    advNet: i / 100,
  }));

  // T10 is far better than its ratings say; T39 is far worse.
  const disagree = agree.map(t2 =>
    t2.school === "T10" ? { ...t2, advNet: 0.39 }
    : t2.school === "T39" ? { ...t2, advNet: 0.10 }
    : t2
  );

  await t.test("promotes a team the raw ratings undersell", () => {
    const withAdv = computePowerRatings(disagree, 6);
    const withoutAdv = computePowerRatings(disagree.map(x => ({ ...x, advNet: null })), 6);
    assert.ok(
      withAdv.get("T10")!.rank < withoutAdv.get("T10")!.rank,
      `T10 should climb: ${withoutAdv.get("T10")!.rank} -> ${withAdv.get("T10")!.rank}`
    );
  });

  await t.test("demotes a team the raw ratings flatter", () => {
    const withAdv = computePowerRatings(disagree, 6);
    const withoutAdv = computePowerRatings(disagree.map(x => ({ ...x, advNet: null })), 6);
    assert.ok(
      withAdv.get("T39")!.rank > withoutAdv.get("T39")!.rank,
      `T39 should fall: ${withoutAdv.get("T39")!.rank} -> ${withAdv.get("T39")!.rank}`
    );
  });

  await t.test("leaves the order alone when every source agrees", () => {
    // The adjusted term is a third opinion, not noise. When it says the same
    // thing as SP+ and FPI, nothing should move.
    const withAdv = computePowerRatings(agree, 6);
    const withoutAdv = computePowerRatings(agree.map(x => ({ ...x, advNet: null })), 6);
    for (const school of withAdv.keys()) {
      assert.equal(withAdv.get(school)!.rank, withoutAdv.get(school)!.rank, school);
    }
  });

  await t.test("blends by exactly ADV_WEIGHT, not by some smaller amount", () => {
    // The failure this guards against: adding raw PPA (~0.4) to SP+ (~40)
    // without rescaling. That "works", produces no errors, and contributes
    // about one percent of the weight it claims to. Pinning the arithmetic
    // means shrinking the weight breaks the test instead of passing quietly.
    const withAdv = computePowerRatings(disagree, 0);
    const withoutAdv = computePowerRatings(disagree.map(x => ({ ...x, advNet: null })), 0);
    const scale = advScaleFactors(disagree)!;
    const advPart = advOnSpScale(0.39, scale) as number;
    const expected = 0.8 * withoutAdv.get("T10")!.rating + 0.2 * advPart;
    assert.ok(
      Math.abs(withAdv.get("T10")!.rating - expected) < 1e-9,
      `expected ${expected}, got ${withAdv.get("T10")!.rating}`
    );
  });

  await t.test("falls back to the old SP+/FPI blend when nothing carries advNet", () => {
    const p = computePowerRatings(agree.map(x => ({ ...x, advNet: null })), 0);
    // 0.6*39 + 0.4*39 = 39, unchanged from before this feature existed.
    assert.equal(p.get("T39")!.rating, 39);
  });

  await t.test("still ranks a team whose only signal is adjusted efficiency", () => {
    const mixed = agree.map((x, i) => (i === 0 ? { ...x, sp: null, fpi: null } : x));
    const p = computePowerRatings(mixed, 0);
    assert.ok(p.has("T00"));
    assert.ok(Number.isFinite(p.get("T00")!.rating));
  });
});
