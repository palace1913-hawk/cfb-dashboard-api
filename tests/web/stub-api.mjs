/**
 * Stub Worker API for the page smoke tests.
 *
 * Every response is the shape the real API returns when the season has not
 * started — empty lists, zero counts — because that is the state most likely
 * to break a page. A renderer that assumes at least one row is exactly the
 * kind of bug this suite exists to catch, and it will not show up against
 * fixtures full of data.
 */
export const STUB = {
  "/api/health": { status: "ok", checkedAt: 0, counts: { ok: 12, stale: 0, error: 0 }, problems: [], tables: {}, notes: [] },
  "/api/scoreboard": { season: 2026, games: [] },
  "/api/teams": { teams: [{ id: 1, school: "Alabama", conference: "SEC", classification: "fbs" }] },
  "/api/favorites": { teams: [] },
  "/api/rankings": { season: 2026, polls: [] },
  "/api/ratings/sp": { season: 2026, ratings: [] },
  "/api/ratings/fpi": { season: 2026, ratings: [] },
  "/api/records": { season: 2026, records: [] },
  "/api/betting": { year: 2026, games: [] },
  "/api/recruiting/teams": { year: 2026, teams: [] },
  "/api/matchup": { error: "no matchup history found" },
  "/api/espn/portal": { season: 2026, players: [] },

  "/api/fantasy/league": {
    season: 2026, state: "open", rankedTeams: 25, poolSize: 893, week: 1, block: 1,
    managers: [{ id: 1, name: "Rick" }, { id: 4, name: "DeAnna" }], lockAt: null, locked: false,
  },
  "/api/fantasy/players": { players: [] },
  "/api/fantasy/rankings": { season: 2026, week: 1, weeks: [], players: [], note: "no weekly stats stored yet" },
  "/api/fantasy/matchups": { season: 2026, week: 1, block: 1, matchups: [], lockAt: null, locked: false },
  "/api/fantasy/standings": { standings: [] },
  "/api/fantasy/live": {
    season: 2026, week: 1, block: 1, stats_updated_at: null,
    matchups: [{
      final: false,
      home: { name: "Rick", manager_id: 1, points: 0, playing: 0, upcoming: 7, done: 0 },
      away: { name: "DeAnna", manager_id: 4, points: 0, playing: 0, upcoming: 7, done: 0 },
    }],
    rosters: { "1": [], "4": [] },
  },
  "/api/fantasy/squad": { manager_id: 1, block: 1, players: [] },
  "/api/fantasy/lineup": { ok: true, slots: {} },

  "/api/scout/meta": {
    season: 2026, weeksPlayed: 0, ready: false,
    conferences: ["ACC", "Big Ten", "Big 12", "SEC"],
    teams: [{ team: "Alabama" }, { team: "Texas" }],
  },
  "/api/scout/hot": { season: 2026, ready: false, hot: [], not: [] },
  "/api/scout/top": { season: 2026, week: 1, ready: false, byPosition: {} },
  "/api/scout/adjusted": { season: 2026, dir: "under", ready: false, players: [] },
  "/api/scout/watchlist": { players: [] },
  "/api/scout/search": { players: [] },

  // One real-shaped game, so the slate renderer and the context strip both
  // actually run. An empty slate would exercise neither.
  "/api/pickem/slate": {
    season: 2026, week: 1, locked: false, myPicks: [],
    games: [{
      game_id: 401856634, home_team: "Alabama", away_team: "East Carolina",
      home_rank: 13, away_rank: null, home_win_pts: 1, away_win_pts: 9,
      start_date: "2026-09-05T16:00:00.000Z", formatted_spread: "Alabama -28.5",
    }],
  },
  "/api/context": {
    season: 2026, week: 1,
    games: [{
      game_id: 401856634, start_date: "2026-09-05T16:00:00.000Z",
      home_team: "Alabama", away_team: "East Carolina", neutral_site: false,
      weather: { temperature: 94, wind_speed: 17.2, precipitation: 0, snowfall: 0, condition: "Sunny", dome: false },
      weather_notable: true,
      home_win_prob: 0.94, spread: -28.5,
      home_ats: "9-6", away_ats: "7-6",
      home_cover_margin: -0.9, away_cover_margin: 1.4,
    }],
  },
  "/api/pickem/leaderboard": { players: [] },
  "/api/pickem/picks": { picks: [] },
  "/api/pickem/results": { results: [] },

  "/api/cfp/meta": { season: 2026, week: 1, ready: false, weeks: [] },
  "/api/cfp/rankings": { season: 2026, week: 1, model: [], ai: [], disagreements: [] },
  "/api/cfp/bracket": { season: 2026, week: 1, seeds: [], bubble: [] },
};

/** Longest-prefix match, so /api/scout/player/123 resolves to a sensible shape. */
export function stubFor(url) {
  const path = url.split("?")[0];
  if (STUB[path]) return STUB[path];
  const hit = Object.keys(STUB).filter(k => path.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  if (hit) return STUB[hit];
  // Unknown endpoint: an empty object rather than a 404, so a page that calls
  // something this stub has not learned about yet still renders instead of
  // failing the run for an unrelated reason.
  return {};
}
