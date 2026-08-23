/**
 * Transfer portal normalisation.
 *
 * The feed's exact field names were never observed from the build environment
 * (CFBD needs a key it does not have), so the parser accepts both camelCase and
 * snake_case. These tests pin the two rules that matter: an unusable row is
 * DROPPED rather than stored half-formed, and eligibility is carried through
 * verbatim rather than interpreted into "years remaining" — a number nobody
 * can compute correctly and which would be believed if we printed it.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { normalizePortalRow, normalizePortal, portalHistory } from "../src/lib/portal";

describe("normalizePortalRow", () => {
  test("reads camelCase, as the API is documented", () => {
    const r = normalizePortalRow({
      season: 2026, firstName: "Nico", lastName: "Iamaleava", position: "QB",
      origin: "Tennessee", destination: "UCLA", transferDate: "2025-04-16",
      eligibility: "Sophomore", rating: 0.98, stars: 5,
    }, 2026)!;
    assert.equal(r.player, "Nico Iamaleava");
    assert.equal(r.origin, "Tennessee");
    assert.equal(r.destination, "UCLA");
    assert.equal(r.stars, 5);
    assert.equal(r.eligibility, "Sophomore");
  });

  test("reads snake_case too, because the shape was never observed", () => {
    const r = normalizePortalRow({
      first_name: "Sam", last_name: "Leavitt", origin_team: "Michigan State",
      destination_team: "Arizona State", transfer_date: "2024-12-02",
    }, 2026)!;
    assert.equal(r.player, "Sam Leavitt");
    assert.equal(r.origin, "Michigan State");
    assert.equal(r.destination, "Arizona State");
  });

  test("an uncommitted player is real data, not a missing row", () => {
    const r = normalizePortalRow({ player: "A Player", origin: "Baylor" }, 2026)!;
    assert.equal(r.destination, null);
    assert.equal(r.origin, "Baylor");
  });

  test("no name or no origin is a parse failure, and is dropped", () => {
    assert.equal(normalizePortalRow({ origin: "Iowa" }, 2026), null);
    assert.equal(normalizePortalRow({ player: "Nobody" }, 2026), null);
    assert.equal(normalizePortalRow(null, 2026), null);
    assert.equal(normalizePortalRow("nope", 2026), null);
  });

  test("eligibility is carried verbatim and never turned into a number", () => {
    const r = normalizePortalRow({ player: "X Y", origin: "Utah", class: "Redshirt Junior" }, 2026)!;
    assert.equal(r.eligibility, "Redshirt Junior");
    assert.equal((r as any).yearsRemaining, undefined, "we do not compute what nobody can compute");
  });

  test("initials with and without periods produce the SAME join key", () => {
    // "D.J." vs "DJ" is a real and common split between feeds. The join key is
    // the squashed form for exactly this reason; using the spaced form here
    // was a bug, and it would have silently failed to link a lot of players.
    const a = normalizePortalRow({ player: "D.J. Uiagalelei", origin: "Oregon State" }, 2026)!;
    const b = normalizePortalRow({ player: "DJ Uiagalelei", origin: "Oregon State" }, 2026)!;
    assert.equal(a.playerKey, b.playerKey);
  });
});

describe("normalizePortal", () => {
  test("drops junk and de-duplicates the same move", () => {
    const out = normalizePortal([
      { player: "A B", origin: "Iowa", destination: "Ohio State" },
      { player: "A B", origin: "Iowa", destination: "Ohio State" },
      { origin: "no name" },
      null,
    ], 2026);
    assert.equal(out.length, 1);
  });

  test("a non-array payload yields nothing rather than throwing", () => {
    assert.deepEqual(normalizePortal(null, 2026), []);
    assert.deepEqual(normalizePortal({ items: [] }, 2026), []);
  });
});

describe("portalHistory — the sequence is the point", () => {
  test("counts transfers and builds the school path in order", () => {
    const rows = normalizePortal([
      { player: "J Q", origin: "Georgia", destination: "Miami", season: 2024 },
      { player: "J Q", origin: "Miami", destination: "Texas", season: 2026 },
    ], 2026);
    const h = portalHistory(rows);
    assert.equal(h.transfers, 2);
    assert.deepEqual(h.schools, ["Georgia", "Miami", "Texas"]);
  });

  test("one move is one transfer, two schools", () => {
    const h = portalHistory(normalizePortal([{ player: "A", origin: "LSU", destination: "TCU" }], 2026));
    assert.equal(h.transfers, 1);
    assert.deepEqual(h.schools, ["LSU", "TCU"]);
  });

  test("an uncommitted move does not invent a destination school", () => {
    const h = portalHistory(normalizePortal([{ player: "A", origin: "LSU" }], 2026));
    assert.deepEqual(h.schools, ["LSU"]);
  });

  test("no rows is an empty history, not a crash", () => {
    const h = portalHistory([]);
    assert.equal(h.transfers, 0);
    assert.deepEqual(h.schools, []);
  });
});
