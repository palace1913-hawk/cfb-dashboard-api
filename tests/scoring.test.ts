/**
 * Tests for the scoring core.
 *
 * These cover the code where a bug is SILENT — where the app keeps producing
 * plausible-looking numbers that are wrong, and nobody notices until somebody
 * argues about the standings in November. That is a narrow target on purpose:
 * this is not an attempt at coverage, it is a guard on the arithmetic and the
 * one data-shape assumption everything downstream depends on.
 *
 *   npm test
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  fantasyPoints,
  pivotPlayerStats,
  blockOf,
  blockFirstWeek,
  blockLastWeek,
  lastBlock,
  roundRobin,
  autoLineup,
  squadLegality,
} from "../src/routes/fantasy";

// ===========================================================================
describe("fantasyPoints", () => {
  test("scores a full stat line to the documented formula", () => {
    // 324 pass yds /25 = 12.96, 3 pass TD = 12, 1 INT = -2  -> 22.96
    assert.equal(fantasyPoints({ pass_yds: 324, pass_td: 3, pass_int: 1 }), 22.96);
  });

  test("rushing and receiving yards are worth the same per yard, TDs the same", () => {
    assert.equal(fantasyPoints({ rush_yds: 100, rush_td: 1 }), 16);
    assert.equal(fantasyPoints({ rec_yds: 100, rec_td: 1 }), 16);
  });

  test("receptions are worth nothing on their own — this league is not PPR", () => {
    assert.equal(fantasyPoints({ rec: 9 }), 0);
    assert.equal(fantasyPoints({ rec: 9, rec_yds: 90 }), 9);
  });

  test("turnovers subtract", () => {
    assert.equal(fantasyPoints({ pass_int: 2 }), -4);
    assert.equal(fantasyPoints({ fum_lost: 1 }), -2);
    assert.equal(fantasyPoints({ rush_yds: 50, fum_lost: 1 }), 3);
  });

  test("missing fields are zero, never NaN", () => {
    // The silent-bug guard. If a stat key is ever renamed upstream the field
    // arrives undefined; this must yield a number, not NaN poisoning a total.
    assert.equal(fantasyPoints({}), 0);
    assert.equal(fantasyPoints({ pass_yds: undefined, rush_td: null }), 0);
    assert.ok(Number.isFinite(fantasyPoints({ rec_yds: undefined })));
  });

  test("rounds to two decimals", () => {
    // 133/25 = 5.32 exactly; 7/25 = 0.28; 1/3-style repeats must not leak.
    assert.equal(fantasyPoints({ pass_yds: 133 }), 5.32);
    assert.equal(fantasyPoints({ rush_yds: 7 }), 0.7);
    const p = fantasyPoints({ pass_yds: 1 });
    assert.equal(p, Math.round(p * 100) / 100);
  });

  test("a realistic quarterback line", () => {
    // 287/25 = 11.48, +2 TD = 8, -1 INT = -2, 41 rush yds = 4.1, 1 rush TD = 6
    assert.equal(
      fantasyPoints({ pass_yds: 287, pass_td: 2, pass_int: 1, rush_yds: 41, rush_td: 1 }),
      27.58
    );
  });
});

// ===========================================================================
describe("pivotPlayerStats", () => {
  // CFBD's /games/players is stat-type-major: the same athlete appears once per
  // (category, type), and "YDS" exists under passing, rushing AND receiving.
  // Keying the pivot on category is what stops a QB's passing yards being
  // recorded as rushing yards — a bug that would look entirely plausible.
  const box = (team: string, cats: any[]) => ({ teams: [{ team, categories: cats }] });
  const cat = (name: string, types: any[]) => ({ name, types });
  const type = (name: string, athletes: any[]) => ({ name, athletes });
  const ath = (id: string, name: string, stat: any) => ({ id, name, stat });

  test("keeps same-named stats in different categories apart", () => {
    const rows = pivotPlayerStats([
      box("Texas", [
        cat("passing", [type("YDS", [ath("1", "QB One", 300)])]),
        cat("rushing", [type("YDS", [ath("1", "QB One", 40)])]),
      ]),
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].pass_yds, 300);
    assert.equal(rows[0].rush_yds, 40);
    // 300/25 = 12, 40/10 = 4
    assert.equal(rows[0].points, 16);
  });

  test("merges one athlete's categories into a single row", () => {
    const rows = pivotPlayerStats([
      box("Georgia", [
        cat("rushing", [type("YDS", [ath("7", "RB Seven", 88)]), type("TD", [ath("7", "RB Seven", 1)])]),
        cat("receiving", [type("REC", [ath("7", "RB Seven", 4)]), type("YDS", [ath("7", "RB Seven", 31)])]),
        cat("fumbles", [type("LOST", [ath("7", "RB Seven", 1)])]),
      ]),
    ]);
    assert.equal(rows.length, 1);
    const r = rows[0];
    assert.equal(r.team, "Georgia");
    assert.deepEqual(
      { rush_yds: r.rush_yds, rush_td: r.rush_td, rec: r.rec, rec_yds: r.rec_yds, fum_lost: r.fum_lost },
      { rush_yds: 88, rush_td: 1, rec: 4, rec_yds: 31, fum_lost: 1 }
    );
    // 8.8 + 6 + 3.1 - 2 = 15.9
    assert.equal(r.points, 15.9);
  });

  test("parses comma-grouped and string stats — CFBD sends strings", () => {
    const rows = pivotPlayerStats([
      box("Ohio State", [cat("passing", [type("YDS", [ath("9", "QB Nine", "1,024")])])]),
    ]);
    assert.equal(rows[0].pass_yds, 1024);
  });

  test("ignores unknown categories and types instead of throwing", () => {
    const rows = pivotPlayerStats([
      box("Iowa", [
        cat("punting", [type("YDS", [ath("3", "P Three", 400)])]),
        cat("rushing", [type("CAR", [ath("3", "P Three", 2)]), type("YDS", [ath("3", "P Three", 9)])]),
      ]),
    ]);
    // Punting yards must not become passing/rushing yards; carries are not scored.
    assert.equal(rows[0].pass_yds, 0);
    assert.equal(rows[0].rush_yds, 9);
    assert.equal(rows[0].points, 0.9);
  });

  test("survives empty, null and malformed input", () => {
    assert.deepEqual(pivotPlayerStats([]), []);
    assert.deepEqual(pivotPlayerStats(null as any), []);
    assert.deepEqual(pivotPlayerStats([{}] as any), []);
    assert.deepEqual(pivotPlayerStats([box("X", [cat("passing", [type("YDS", [])])])]), []);
  });

  test("drops athletes with no id rather than inventing a row", () => {
    const rows = pivotPlayerStats([
      box("X", [cat("rushing", [type("YDS", [{ name: "No Id", stat: 50 }])])]),
    ]);
    assert.deepEqual(rows, []);
  });
});

// ===========================================================================
describe("blocks", () => {
  test("weeks 1-3 are block 1, 4-6 block 2", () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(blockOf), [1, 1, 1, 2, 2, 2, 3]);
  });
  test("block boundaries round-trip", () => {
    for (let b = 1; b <= lastBlock(); b++) {
      assert.equal(blockOf(blockFirstWeek(b)), b);
      assert.equal(blockOf(blockLastWeek(b)), b);
    }
  });
  test("clamps a nonsense week rather than returning block 0 or negative", () => {
    assert.equal(blockOf(0), 1);
    assert.equal(blockOf(-5), 1);
  });
});

// ===========================================================================
describe("roundRobin", () => {
  test("every manager plays every other exactly once", () => {
    const ids = [1, 2, 3, 4, 5, 6];
    const rounds = roundRobin(ids);
    assert.equal(rounds.length, ids.length - 1);
    const seen = new Set<string>();
    for (const round of rounds) {
      for (const [a, b] of round) {
        assert.notEqual(a, b, "a manager must never be scheduled against himself");
        if (a === null || b === null) continue;
        const key = [a, b].sort((x, y) => x - y).join("-");
        assert.ok(!seen.has(key), `duplicate matchup ${key}`);
        seen.add(key);
      }
    }
    assert.equal(seen.size, (ids.length * (ids.length - 1)) / 2);
  });

  test("an odd number of managers gives exactly one bye per round", () => {
    const rounds = roundRobin([1, 2, 3, 4, 5]);
    for (const round of rounds) {
      const byes = round.filter(([a, b]) => a === null || b === null);
      assert.equal(byes.length, 1);
    }
  });

  test("two managers, one round", () => {
    assert.equal(roundRobin([1, 2]).length, 1);
  });
});

// ===========================================================================
describe("autoLineup", () => {
  const p = (id: string, position: string) => ({ player_id: id, position });

  test("fills every starting slot from a legal squad and never repeats a player", () => {
    const out = autoLineup([
      p("qb", "QB"), p("rb1", "RB"), p("rb2", "RB"),
      p("wr1", "WR"), p("wr2", "WR"), p("te", "TE"), p("wr3", "WR"),
    ]);
    assert.deepEqual(Object.keys(out).sort(), ["FLEX", "QB", "RB1", "RB2", "TE", "WR1", "WR2"]);
    const used = Object.values(out);
    assert.equal(new Set(used).size, used.length, "a player was started in two slots");
  });

  test("a fullback can fill a running back slot", () => {
    const out = autoLineup([p("fb", "FB"), p("rb", "RB")]);
    assert.deepEqual([out.RB1, out.RB2].sort(), ["fb", "rb"]);
  });

  test("leaves slots empty rather than mis-assigning a position", () => {
    const out = autoLineup([p("qb", "QB")]);
    assert.equal(out.QB, "qb");
    assert.equal(out.WR1, undefined);
    assert.equal(out.TE, undefined);
  });

  test("an empty squad produces an empty lineup, not a crash", () => {
    assert.deepEqual(autoLineup([]), {});
  });
});

// ===========================================================================
describe("squadLegality", () => {
  const legal = ["QB", "RB", "RB", "WR", "WR", "TE"];

  test("accepts a squad that meets every minimum", () => {
    const r = squadLegality(legal);
    assert.equal(r.legal, true);
    assert.deepEqual(r.missing, {});
  });

  test("names exactly what is short, and by how many", () => {
    const r = squadLegality(["QB", "RB", "WR", "TE"]);
    assert.equal(r.legal, false);
    assert.deepEqual(r.missing, { RB: 1, WR: 1 });
  });

  test("fullbacks count toward the running back minimum", () => {
    assert.equal(squadLegality(["QB", "RB", "FB", "WR", "WR", "TE"]).legal, true);
  });

  test("an empty squad is not legal", () => {
    assert.equal(squadLegality([]).legal, false);
  });
});
