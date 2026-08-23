import test from "node:test";
import assert from "node:assert/strict";
import { mapWeather, weatherIsNotable, mapAts, atsRecord, mapWp, normaliseProb } from "../src/lib/gameContext";
import { mapCalendarWeek, weekForDate } from "../src/lib/calendar";

// ---------------------------------------------------------------- calendar --
test("mapCalendarWeek", async (t) => {
  await t.test("maps the documented shape", () => {
    const w = mapCalendarWeek({
      season: 2026, week: 3, seasonType: "regular",
      firstGameStart: "2026-09-10T23:00:00.000Z",
      lastGameStart: "2026-09-13T03:30:00.000Z",
    })!;
    assert.equal(w.week, 3);
    assert.equal(w.seasonType, "regular");
    assert.equal(w.firstGame, "2026-09-10T23:00:00.000Z");
  });

  await t.test("accepts snake_case and startDate/endDate spellings", () => {
    const a = mapCalendarWeek({ week: 1, first_game_start: "2026-08-29T16:00:00Z" })!;
    assert.equal(a.firstGame, "2026-08-29T16:00:00Z");
    const b = mapCalendarWeek({ week: 1, startDate: "2026-08-29T16:00:00Z" })!;
    assert.equal(b.firstGame, "2026-08-29T16:00:00Z");
  });

  await t.test("defaults the season type rather than dropping the row", () => {
    assert.equal(mapCalendarWeek({ week: 2 })!.seasonType, "regular");
  });

  await t.test("a row without a week cannot be keyed", () => {
    assert.equal(mapCalendarWeek({ firstGameStart: "2026-08-29T16:00:00Z" }), null);
  });
});

test("weekForDate", async (t) => {
  // A real-shaped 2026 opening: week 1 starts Aug 29, then weekly.
  const weeks = [
    { week: 1, seasonType: "regular", firstGame: "2026-08-29T16:00:00Z", lastGame: "2026-08-31T02:00:00Z" },
    { week: 2, seasonType: "regular", firstGame: "2026-09-05T16:00:00Z", lastGame: "2026-09-07T02:00:00Z" },
    { week: 3, seasonType: "regular", firstGame: "2026-09-12T16:00:00Z", lastGame: "2026-09-14T02:00:00Z" },
  ];
  const at = (iso: string) => Date.parse(iso);

  await t.test("before the season opens it is week 1", () => {
    assert.equal(weekForDate(weeks, at("2026-08-23T17:00:00Z")), 1);
  });

  await t.test("mid-week-2 Saturday is week 2", () => {
    assert.equal(weekForDate(weeks, at("2026-09-05T20:00:00Z")), 2);
  });

  await t.test("between weeks it stays on the week that just finished", () => {
    // Wednesday. THIS is the behaviour that matters: rolling forward early
    // would make the fantasy scorer abandon results people are still reading.
    assert.equal(weekForDate(weeks, at("2026-09-09T15:00:00Z")), 2);
  });

  await t.test("after the last known week it stays there rather than inventing one", () => {
    assert.equal(weekForDate(weeks, at("2026-12-25T15:00:00Z")), 3);
  });

  await t.test("returns null when it cannot answer, so the caller can fall back", () => {
    assert.equal(weekForDate([], at("2026-09-05T20:00:00Z")), null);
    assert.equal(weekForDate([{ week: 1, seasonType: "regular", firstGame: null, lastGame: null }], 0), null);
    assert.equal(weekForDate([{ week: 1, seasonType: "regular", firstGame: "not a date", lastGame: null }], 0), null);
  });

  await t.test("is not fooled by weeks arriving out of order", () => {
    const shuffled = [weeks[2], weeks[0], weeks[1]];
    assert.equal(weekForDate(shuffled, at("2026-09-05T20:00:00Z")), 2);
  });
});

// ----------------------------------------------------------------- weather --
test("mapWeather", async (t) => {
  await t.test("maps the documented shape", () => {
    const w = mapWeather({
      id: 401, season: 2026, week: 2, temperature: 41.2, windSpeed: 18.5,
      precipitation: 0.12, dewPoint: 30, humidity: 71, weatherCondition: "Light Rain", dome: false,
    })!;
    assert.equal(w.gameId, 401);
    assert.equal(w.temperature, 41.2);
    assert.equal(w.windSpeed, 18.5);
    assert.equal(w.condition, "Light Rain");
    assert.equal(w.dome, 0);
  });

  await t.test("accepts gameId and snake_case as alternatives", () => {
    assert.equal(mapWeather({ gameId: 7, wind_speed: 4 })!.gameId, 7);
    assert.equal(mapWeather({ game_id: 8, wind_speed: 4 })!.windSpeed, 4);
  });

  await t.test("a row with no game id cannot be keyed", () => {
    assert.equal(mapWeather({ temperature: 50 }), null);
  });

  await t.test("distinguishes 'not a dome' from 'unknown'", () => {
    // 0 and null mean different things: one says it is outdoors, the other
    // says CFBD did not tell us. Collapsing them would mark every unknown
    // venue as open-air.
    assert.equal(mapWeather({ id: 1, dome: false })!.dome, 0);
    assert.equal(mapWeather({ id: 1, dome: true })!.dome, 1);
    assert.equal(mapWeather({ id: 1 })!.dome, null);
  });
});

test("weatherIsNotable", async (t) => {
  await t.test("a dome is never notable, whatever else it says", () => {
    assert.equal(weatherIsNotable({ dome: 1, windSpeed: 40, precipitation: 2, temperature: 10 }), false);
  });
  await t.test("wind at or above 15 counts", () => {
    assert.equal(weatherIsNotable({ windSpeed: 14.9 }), false);
    assert.equal(weatherIsNotable({ windSpeed: 15 }), true);
  });
  await t.test("any precipitation or snow counts", () => {
    assert.equal(weatherIsNotable({ precipitation: 0 }), false);
    assert.equal(weatherIsNotable({ precipitation: 0.01 }), true);
    assert.equal(weatherIsNotable({ snowfall: 0.1 }), true);
  });
  await t.test("freezing and heat count, mild does not", () => {
    assert.equal(weatherIsNotable({ temperature: 32 }), true);
    assert.equal(weatherIsNotable({ temperature: 90 }), true);
    assert.equal(weatherIsNotable({ temperature: 68 }), false);
  });
  await t.test("knowing nothing is not the same as knowing it is fine", () => {
    // All-null must not be reported as notable, or every game with missing
    // weather gets flagged and the flag stops meaning anything.
    assert.equal(weatherIsNotable({}), false);
    assert.equal(weatherIsNotable({ temperature: null, windSpeed: null }), false);
  });
});

// --------------------------------------------------------------------- ATS --
test("mapAts / atsRecord", async (t) => {
  await t.test("maps the payload CFBD actually returns", () => {
    // Verbatim from the 2025 response, not from the docs. An earlier version
    // of this mapper invented over/under fields that do not exist on this
    // endpoint and missed games and avgCoverMargin, which do.
    const a = mapAts({
      year: 2025, teamId: 333, team: "Alabama", conference: "SEC",
      games: 15, atsWins: 9, atsLosses: 6, atsPushes: 0, avgCoverMargin: -0.9,
    })!;
    assert.equal(a.team, "Alabama");
    assert.equal(a.conference, "SEC");
    assert.equal(a.games, 15);
    assert.equal(a.atsWins, 9);
    assert.equal(a.atsLosses, 6);
    assert.equal(a.avgCoverMargin, -0.9);
    assert.equal(atsRecord(a), "9-6");
  });

  await t.test("keeps a negative cover margin negative", () => {
    // -0.9 means backing Alabama against the number lost money on average.
    // Any absolute-value or sign flip here reverses the meaning entirely.
    assert.equal(mapAts({ team: "A", avgCoverMargin: -0.9 })!.avgCoverMargin, -0.9);
    assert.equal(mapAts({ team: "B", avgCoverMargin: 3.4 })!.avgCoverMargin, 3.4);
    assert.equal(mapAts({ team: "C" })!.avgCoverMargin, null);
  });

  await t.test("records a push when there is one", () => {
    assert.equal(atsRecord({ atsWins: 7, atsLosses: 5, atsPushes: 1 }), "7-5-1");
  });

  await t.test("omits pushes when there are none", () => {
    assert.equal(atsRecord({ atsWins: 8, atsLosses: 4, atsPushes: 0 }), "8-4");
    assert.equal(atsRecord({ atsWins: 8, atsLosses: 4, atsPushes: null }), "8-4");
  });

  await t.test("returns null rather than a fake 0-0 record", () => {
    // "0-0" reads as "played twelve games and never covered". Absent is absent.
    assert.equal(atsRecord({ atsWins: null, atsLosses: null, atsPushes: null }), null);
    assert.equal(atsRecord({ atsWins: 3, atsLosses: null, atsPushes: null }), null);
  });

  await t.test("a row with no team cannot be keyed", () => {
    assert.equal(mapAts({ atsWins: 3 }), null);
  });
});

// ---------------------------------------------------- pregame win probability --
test("normaliseProb", async (t) => {
  await t.test("passes a proper probability through", () => {
    assert.equal(normaliseProb(0.65), 0.65);
    assert.equal(normaliseProb(0), 0);
    assert.equal(normaliseProb(1), 1);
  });
  await t.test("converts a percentage", () => {
    // A 65 stored as a probability renders as 6500%.
    assert.equal(normaliseProb(65), 0.65);
    assert.equal(normaliseProb(100), 1);
  });
  await t.test("rejects nonsense instead of displaying it", () => {
    assert.equal(normaliseProb(-3), null);
    assert.equal(normaliseProb(140), null);
    assert.equal(normaliseProb(null), null);
  });
});

test("mapWp", async (t) => {
  await t.test("maps the documented shape", () => {
    const w = mapWp({ gameId: 900, season: 2026, week: 2, homeTeam: "Iowa", awayTeam: "Purdue", spread: -7.5, homeWinProb: 0.71 })!;
    assert.equal(w.gameId, 900);
    assert.equal(w.homeTeam, "Iowa");
    assert.equal(w.spread, -7.5);
    assert.equal(w.homeWinProb, 0.71);
  });
  await t.test("normalises a percentage form", () => {
    assert.equal(mapWp({ gameId: 1, homeWinProb: 71 })!.homeWinProb, 0.71);
  });
  await t.test("a row with no game id cannot be keyed", () => {
    assert.equal(mapWp({ homeTeam: "Iowa" }), null);
  });
});

// ------------------------------------------------------- scout metric specs --
import { USAGE_METRIC, PPA_METRIC } from "../src/lib/scout";

test("scout metric specs", async (t) => {
  await t.test("PPA is fetched per WEEK, not as a season average", () => {
    // The regression this exists to stop: reverting to /ppa/players/season
    // turns scout_week_stats.ppa back into a running average stamped on a
    // week. Nothing breaks, no error appears — the trends just quietly stop
    // reflecting what happened in any given week.
    const spec = PPA_METRIC(2026, 4);
    assert.equal(spec.path, "/ppa/players/games");
    assert.equal(spec.params.week, "4");
    assert.equal(spec.params.year, "2026");
    assert.equal(spec.column, "ppa");
  });

  await t.test("PPA reads the all-plays average", () => {
    const spec = PPA_METRIC(2026, 1);
    assert.equal(spec.pick({ averagePPA: { all: 0.42, pass: 0.6 } }), 0.42);
    assert.equal(spec.pick({ averagePPA: 0.31 }), 0.31);
    assert.equal(spec.pick({ ppa: 0.19 }), 0.19);
    assert.equal(spec.pick({}), null);
  });

  await t.test("usage stays season-scoped, with no week parameter", () => {
    // Not an oversight: CFBD has no per-week usage endpoint. Asserting the
    // absence stops someone 'fixing' it by adding a week param that the
    // endpoint ignores, which would look like a per-week figure and not be one.
    const spec = USAGE_METRIC(2026);
    assert.equal(spec.path, "/player/usage");
    assert.equal(spec.params.week, undefined);
    assert.equal(spec.column, "usage");
    assert.equal(spec.pick({ usage: { overall: 0.24 } }), 0.24);
  });
});
