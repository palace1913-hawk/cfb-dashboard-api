/**
 * Tests for the ESPN layer's pure core.
 *
 * The target is the same as the other test files in here: the code where a bug
 * is SILENT. Nothing below touches the network or D1 — those halves fail
 * loudly and are logged. What fails quietly is the judgement:
 *
 *   - a name normaliser that drops one match too many, so a scouting card
 *     silently has no headshot;
 *   - a name normaliser that drops one match too FEW, so a card has somebody
 *     else's face on it;
 *   - a status mapper that turns a word it does not know into 'active', so an
 *     injured starter reads as healthy — the single most dangerous bug this
 *     feature can have;
 *   - a differ that writes an event on every poll (a six-week injury becomes
 *     six hundred rows and the history is unreadable), or that writes none on
 *     a real change (the history is wrong), or that invents a recovery out of
 *     a player simply falling out of the feed.
 *
 *   npm test
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  normalizePlayerName,
  playerMatchKey,
  matchPlayers,
  normalizeInjuryStatus,
  diffInjuries,
  extractRosterAthletes,
  readAthleteStatus,
  parseNewsArticles,
  type InjuryObservation,
  type InjuryStatusRow,
} from "../src/lib/espn";

// --- fixtures --------------------------------------------------------------

const obs = (
  athlete_id: string,
  status: any,
  extra: Partial<InjuryObservation> = {},
): InjuryObservation => ({
  athlete_id,
  player: extra.player ?? `Player ${athlete_id}`,
  team: extra.team ?? "Alabama",
  position: extra.position ?? "WR",
  status,
  detail: extra.detail ?? null,
});

const prevRow = (
  athlete_id: string, status: string, first_seen = 1000, detail: string | null = null,
): InjuryStatusRow => ({ athlete_id, status, first_seen, detail });

// ===========================================================================
describe("normalizePlayerName", () => {
  test("case and whitespace are not identity", () => {
    assert.equal(normalizePlayerName("  JALEN   MILROE "), "jalen milroe");
  });

  test("accents are stripped, because only one of the two feeds uses them", () => {
    assert.equal(normalizePlayerName("José Álvarez"), "jose alvarez");
    assert.equal(normalizePlayerName("Ka'imi Fairbairn"), "ka imi fairbairn");
  });

  test("generational suffixes come off the end", () => {
    assert.equal(normalizePlayerName("Marvin Harrison Jr."), "marvin harrison");
    assert.equal(normalizePlayerName("Marvin Harrison JR"), "marvin harrison");
    assert.equal(normalizePlayerName("Ray Ray McCloud III"), "ray ray mccloud");
    assert.equal(normalizePlayerName("Robert Griffin IV"), "robert griffin");
  });

  test("a suffix is only a suffix at the END — first names survive", () => {
    // The failure this guards: stripping \bv\b or \bii\b anywhere would turn
    // these into one-word names that then collide with other players.
    assert.equal(normalizePlayerName("Vince Young"), "vince young");
    assert.equal(normalizePlayerName("Ivory Thomas"), "ivory thomas");
    // And a name that is ONLY a suffix token is left alone rather than
    // normalising to "", which would match every other empty string.
    assert.equal(normalizePlayerName("V"), "v");
  });

  test("punctuation differences do not survive into the match key", () => {
    // ESPN and CFBD disagree about all three of these constantly.
    assert.equal(playerMatchKey("T.J. Hockenson"), playerMatchKey("TJ Hockenson"));
    assert.equal(playerMatchKey("Amon-Ra St. Brown"), playerMatchKey("Amon Ra St Brown"));
    assert.equal(playerMatchKey("O'Brien"), playerMatchKey("Obrien"));
  });

  test("garbage in is empty out, not a crash", () => {
    assert.equal(normalizePlayerName(null), "");
    assert.equal(normalizePlayerName(undefined), "");
    assert.equal(normalizePlayerName("   "), "");
    assert.equal(normalizePlayerName(12345), "12345");
  });
});

// ===========================================================================
describe("matchPlayers", () => {
  const scout = [
    { player_id: "c1", name: "Jalen Milroe", team: "Alabama", position: "QB" },
    { player_id: "c2", name: "Ryan Williams", team: "Alabama", position: "WR" },
    { player_id: "c3", name: "Jalen Milroe", team: "Georgia", position: "QB" },
  ];

  test("matches across accents, suffixes and punctuation", () => {
    const r = matchPlayers(
      [
        { athlete_id: "e1", name: "Jalen Milroe Jr.", team: "Alabama" },
        { athlete_id: "e2", name: "Ryan Williams", team: "Alabama" },
      ],
      [
        { player_id: "c1", name: "Jalen Milroe", team: "Alabama" },
        { player_id: "c2", name: "Ryan  Williams", team: "Alabama" },
      ],
    );
    assert.equal(r.links.get("e1"), "c1");
    assert.equal(r.links.get("e2"), "c2");
    assert.equal(r.ambiguous.length, 0);
  });

  test("the same name on two different teams is two different people", () => {
    const r = matchPlayers([{ athlete_id: "e9", name: "Jalen Milroe", team: "Georgia" }], scout);
    assert.equal(r.links.get("e9"), "c3");
    assert.equal(r.links.size, 1);
  });

  test("two SCOUT players with one name on a team: nobody is linked", () => {
    // We cannot tell which card the athlete belongs to, and a wrong headshot
    // on a scouting card is worse than no headshot.
    const r = matchPlayers(
      [{ athlete_id: "e1", name: "Chris Johnson", team: "Alabama" }],
      [
        { player_id: "c1", name: "Chris Johnson", team: "Alabama", position: "RB" },
        { player_id: "c2", name: "Chris Johnson", team: "Alabama", position: "WR" },
      ],
    );
    assert.equal(r.links.size, 0);
    assert.deepEqual(r.ambiguous, ["e1"]);
  });

  test("two ESPN athletes with one name on a team: neither is linked", () => {
    // The mirror image, and just as wrong: one of them would get a scout id
    // that belongs to the other.
    const r = matchPlayers(
      [
        { athlete_id: "e1", name: "Chris Johnson", team: "Alabama" },
        { athlete_id: "e2", name: "Chris Johnson", team: "Alabama" },
      ],
      [{ player_id: "c1", name: "Chris Johnson", team: "Alabama" }],
    );
    assert.equal(r.links.size, 0);
    assert.deepEqual(r.ambiguous.sort(), ["e1", "e2"]);
  });

  test("no counterpart at all is unmatched, not ambiguous", () => {
    // Most of an ESPN roster is defence and specialists that scout_players
    // (skill positions only) has never heard of. That is normal, not an error.
    const r = matchPlayers([{ athlete_id: "e7", name: "Some Linebacker", team: "Alabama" }], scout);
    assert.equal(r.links.size, 0);
    assert.equal(r.ambiguous.length, 0);
    assert.deepEqual(r.unmatched, ["e7"]);
  });

  test("an unrecognised team contributes no links at all", () => {
    // The failure this prevents: falling back to a global name pool and
    // matching an FCS player onto an FBS card.
    const r = matchPlayers([{ athlete_id: "e5", name: "Jalen Milroe", team: "Nowhere Tech" }], scout);
    assert.equal(r.links.size, 0);
  });

  test("empty inputs produce empty output rather than throwing", () => {
    assert.equal(matchPlayers([], []).links.size, 0);
    assert.equal(matchPlayers(null as any, null as any).links.size, 0);
  });
});

// ===========================================================================
describe("normalizeInjuryStatus", () => {
  test("the five-word vocabulary round-trips", () => {
    for (const s of ["out", "doubtful", "questionable", "probable", "active"]) {
      assert.equal(normalizeInjuryStatus(s), s);
    }
  });

  test("ESPN's casings and abbreviations land in the vocabulary", () => {
    assert.equal(normalizeInjuryStatus("Out"), "out");
    assert.equal(normalizeInjuryStatus("O"), "out");
    assert.equal(normalizeInjuryStatus("Questionable"), "questionable");
    assert.equal(normalizeInjuryStatus("Q"), "questionable");
    assert.equal(normalizeInjuryStatus("Active"), "active");
  });

  test("the availability synonyms map the way the notes say they do", () => {
    assert.equal(normalizeInjuryStatus("Day-To-Day"), "questionable");
    assert.equal(normalizeInjuryStatus("Game Time Decision"), "questionable");
    assert.equal(normalizeInjuryStatus("Injured Reserve"), "out");
    assert.equal(normalizeInjuryStatus("Suspended"), "out");
    assert.equal(normalizeInjuryStatus("Available"), "active");
  });

  test("AN UNKNOWN STRING IS NULL, NOT 'active'", () => {
    // The whole point. A word ESPN starts using that we have never seen must
    // read as "we do not know", because the caller's response to null is to
    // log it and leave the player's stored status alone. Mapping it to
    // 'active' would silently show an injured starter as healthy.
    assert.equal(normalizeInjuryStatus("Limited Participation"), null);
    assert.equal(normalizeInjuryStatus("PUP"), null);
    assert.equal(normalizeInjuryStatus(""), null);
    assert.equal(normalizeInjuryStatus(null), null);
    assert.equal(normalizeInjuryStatus(undefined), null);
    assert.equal(normalizeInjuryStatus({}), null);
  });
});

// ===========================================================================
describe("diffInjuries — the ledger rules", () => {
  test("(a) an unchanged status produces NO event", () => {
    // A player out for six weeks polled hourly must be TWO rows in
    // injury_events, not six hundred. This is the assertion that guarantees it.
    const d = diffInjuries([prevRow("1", "out", 1000)], [obs("1", "out")], { observedAt: 5000 });
    assert.equal(d.events.length, 0);
    assert.equal(d.writes.length, 0, "an unchanged row needs no status write either");
    assert.deepEqual(d.touched, ["1"], "only last_seen moves");
  });

  test("(a2) polling the same status a hundred times still produces no events", () => {
    let events = 0;
    const previous = [prevRow("1", "out", 1000)];
    for (let i = 0; i < 100; i++) {
      events += diffInjuries(previous, [obs("1", "out")], { observedAt: 1000 + i * 3600 }).events.length;
    }
    assert.equal(events, 0);
  });

  test("(b) a change produces exactly one event with the correct prev_status", () => {
    const d = diffInjuries(
      [prevRow("1", "out", 1000)],
      [obs("1", "questionable", { player: "Ryan Williams", team: "Alabama", position: "WR" })],
      { observedAt: 5000, week: 7 },
    );
    assert.equal(d.events.length, 1);
    const e = d.events[0];
    assert.equal(e.status, "questionable");
    assert.equal(e.prev_status, "out");
    assert.equal(e.athlete_id, "1");
    assert.equal(e.player, "Ryan Williams");
    assert.equal(e.week, 7);
    assert.equal(e.observed_at, 5000);
    // and the current-state row restarts its clock, because the status did
    assert.equal(d.writes.length, 1);
    assert.equal(d.writes[0].firstSeen, 5000);
  });

  test("first sighting is one event with a NULL prev_status", () => {
    const d = diffInjuries([], [obs("1", "out")], { observedAt: 5000 });
    assert.equal(d.events.length, 1);
    assert.equal(d.events[0].prev_status, null);
    assert.equal(d.writes[0].firstSeen, 5000);
  });

  test("first_seen is NOT reset by a run that only re-reads the injury blurb", () => {
    // ESPN edits the wording of an injury note all the time. "Out since
    // September 14" must not become "out since this morning" because of it.
    const d = diffInjuries(
      [prevRow("1", "out", 1000, "Knee")],
      [obs("1", "out", { detail: "Knee (left) — returns 2026-10-04" })],
      { observedAt: 9000 },
    );
    assert.equal(d.events.length, 0, "a better description is not a transition");
    assert.equal(d.writes.length, 1, "but the detail is still worth storing");
    assert.equal(d.writes[0].firstSeen, 1000, "first_seen survives");
  });

  test("(c) a player vanishing from the feed produces NO 'active' event", () => {
    // ESPN dropping a player from a roster payload is not medical clearance.
    // Synthesising a recovery here would fabricate the exact date this ledger
    // exists to record honestly.
    const d = diffInjuries([prevRow("1", "out", 1000)], [], { observedAt: 5000 });
    assert.equal(d.events.length, 0);
    assert.equal(d.writes.length, 0);
    assert.deepEqual(d.vanished, ["1"]);
    assert.equal(d.touched.length, 0, "an absent player's last_seen must not move");
  });

  test("(c2) an unmappable status is absence, not recovery", () => {
    // The caller declines to build an observation when normalizeInjuryStatus
    // returns null, so the player arrives here looking exactly like one who
    // vanished — and must be treated the same way: nothing written.
    const d = diffInjuries(
      [prevRow("1", "out", 1000)],
      [{ ...obs("1", "out"), status: null as any }],
      { observedAt: 5000 },
    );
    assert.equal(d.events.length, 0);
    assert.equal(d.writes.length, 0);
  });

  test("(d) a re-injury after recovery is a SECOND event, so the season reads as a story", () => {
    // Hurt in week 3, back in week 5, hurt again in week 9. A player with this
    // pattern is a fundamentally different prospect from one hurt once, and a
    // current-status table cannot show the difference — this is the entire
    // reason injury_events exists.
    const ledger: any[] = [];
    let status = { athlete_id: "1", status: "active", first_seen: 100 };

    const step = (s: string, at: number, week: number) => {
      const d = diffInjuries([status], [obs("1", s)], { observedAt: at, week });
      ledger.push(...d.events);
      if (d.writes.length) {
        status = { athlete_id: "1", status: d.writes[0].obs.status, first_seen: d.writes[0].firstSeen };
      }
      return d;
    };

    step("out", 3000, 3);          // week 3: hurt
    step("out", 3600, 3);          // polled again, same day
    step("out", 4200, 4);          // and again
    step("active", 5000, 5);       // week 5: back
    step("active", 5600, 6);       // healthy polls
    step("out", 9000, 9);          // week 9: hurt again

    assert.equal(ledger.length, 3, "three transitions, not six polls");
    assert.deepEqual(
      ledger.map(e => [e.prev_status, e.status, e.week]),
      [["active", "out", 3], ["out", "active", 5], ["active", "out", 9]],
    );
    // And the current row's clock restarted at the re-injury, not at week 3.
    assert.equal(status.first_seen, 9000);
  });

  test("a duplicate athlete inside one payload is observed once", () => {
    const d = diffInjuries([], [obs("1", "out"), obs("1", "questionable")], { observedAt: 5000 });
    assert.equal(d.events.length, 1);
    assert.equal(d.events[0].status, "out", "first observation wins, deterministically");
  });

  test("a Map of previous rows works as well as an array", () => {
    const m = new Map([["1", prevRow("1", "out", 1000)]]);
    assert.equal(diffInjuries(m, [obs("1", "out")], { observedAt: 5000 }).events.length, 0);
  });
});

// ===========================================================================
describe("payload shapes", () => {
  test("roster athletes are GROUPED, and the grouping is unwrapped", () => {
    // Reading payload.athletes as a flat list of players yields three
    // "players" named undefined. This is the shape ESPN actually returns.
    const payload = {
      athletes: [
        { position: "offense", items: [{ id: "1", fullName: "A" }, { id: "2", fullName: "B" }] },
        { position: "defense", items: [{ id: "3", fullName: "C" }] },
      ],
    };
    assert.deepEqual(extractRosterAthletes(payload).map(a => a.id), ["1", "2", "3"]);
  });

  test("a flat array would also be tolerated, and junk yields nothing", () => {
    assert.equal(extractRosterAthletes({ athletes: [{ id: "1", fullName: "A" }] }).length, 1);
    assert.equal(extractRosterAthletes({}).length, 0);
    assert.equal(extractRosterAthletes(null).length, 0);
    assert.equal(extractRosterAthletes({ athletes: "nope" }).length, 0);
  });

  test("an injuries[] entry outranks the roster status field", () => {
    // A player is routinely status.name === "Active" (i.e. on the team) while
    // carrying an injury entry that says Out. Reading `status` first would
    // erase every injury on the feed.
    const a = {
      id: "1", fullName: "Somebody",
      status: { id: "1", name: "Active", type: "active", abbreviation: "A" },
      injuries: [{ status: "Out", date: "2026-09-14T00:00:00Z", details: { type: "Knee", side: "Left" } }],
    };
    const r = readAthleteStatus(a);
    assert.equal(r.status, "out");
    assert.match(r.detail || "", /Knee/);
  });

  test("with no injuries[], the roster status is used", () => {
    const r = readAthleteStatus({ id: "1", status: { name: "Active" }, injuries: [] });
    assert.equal(r.status, "active");
    assert.equal(r.detail, null);
  });

  test("an unknown status comes back null WITH the raw string, so it can be logged", () => {
    const r = readAthleteStatus({ id: "1", status: { name: "Limited Participation" }, injuries: [] });
    assert.equal(r.status, null);
    assert.equal(r.raw, "Limited Participation");
  });

  test("news articles yield team and athlete ids out of categories", () => {
    const rows = parseNewsArticles({
      articles: [{
        id: 456, headline: "Milroe questionable", description: "d", type: "Story",
        published: "2026-09-14T12:00:00Z",
        links: { web: { href: "https://espn.com/x" } },
        images: [{ url: "https://espn.com/i.jpg" }],
        categories: [
          { type: "team", teamId: 333 },
          { type: "athlete", athleteId: 5081820 },
          { type: "league", description: "NCAAF" },
        ],
      }],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, "456");
    assert.equal(rows[0].team_ids, "333");
    assert.equal(rows[0].athlete_ids, "5081820");
    assert.equal(rows[0].url, "https://espn.com/x");
    assert.equal(rows[0].published_at, Math.floor(Date.parse("2026-09-14T12:00:00Z") / 1000));
  });

  test("a headline-less or id-less article is dropped rather than stored broken", () => {
    assert.equal(parseNewsArticles({ articles: [{ id: 1 }] }).length, 0);
    assert.equal(parseNewsArticles({ articles: [{ headline: "no id anywhere" }] }).length, 0);
    assert.equal(parseNewsArticles(null).length, 0);
  });

  test("an unparseable published date becomes 0, never NaN", () => {
    // published_at is NOT NULL and the news index sorts on it; a NaN would
    // poison the ordering rather than just being wrong for one row.
    const rows = parseNewsArticles({ articles: [{ id: "9", headline: "h", published: "not a date" }] });
    assert.equal(rows[0].published_at, 0);
  });
});
