import { Hono } from "hono";
import { weatherIsNotable, atsRecord } from "../lib/gameContext";
import { resolveCurrentWeek } from "../lib/calendar";

export const contextRoute = new Hono<{ Bindings: Env }>();

/**
 * Everything that surrounds a game but is not the game: weather, the market's
 * pregame win probability, and both teams' records against the spread.
 *
 * One route rather than three because nothing wants any of them alone — the
 * Pick'em slate wants all three on the same row. Reads only; the daily cron
 * owns the ingestion.
 */
contextRoute.get("/", async (c) => {
  const env = c.env;
  const season = Number(c.req.query("season") || env.CFBD_SEASON);
  const week = c.req.query("week")
    ? Number(c.req.query("week"))
    : await resolveCurrentWeek(env.DB, season);

  // LEFT JOINs throughout: a game with no weather row is a game we have no
  // weather for, not a game to hide.
  const { results } = await env.DB
    .prepare(
      `SELECT g.id, g.week, g.start_date, g.home_team, g.away_team, g.neutral_site,
              w.temperature, w.wind_speed, w.precipitation, w.snowfall,
              w.weather_condition, w.dome,
              p.home_win_prob, p.spread AS wp_spread,
              ha.ats_wins AS home_ats_w, ha.ats_losses AS home_ats_l, ha.ats_pushes AS home_ats_p,
              ha.avg_cover_margin AS home_cover,
              aa.ats_wins AS away_ats_w, aa.ats_losses AS away_ats_l, aa.ats_pushes AS away_ats_p,
              aa.avg_cover_margin AS away_cover
         FROM games g
         LEFT JOIN game_weather    w  ON w.game_id = g.id
         LEFT JOIN game_wp_pregame p  ON p.game_id = g.id
         LEFT JOIN team_ats        ha ON ha.season = g.season AND ha.team = g.home_team
         LEFT JOIN team_ats        aa ON aa.season = g.season AND aa.team = g.away_team
        WHERE g.season = ? AND g.week = ? AND g.season_type = 'regular'
        ORDER BY g.start_date`
    )
    .bind(season, week)
    .all<any>();

  const n = (v: any) => (v === null || v === undefined ? null : Number(v));
  const r1 = (v: any) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);

  return c.json({
    season,
    week,
    games: (results || []).map(g => {
      const weather = {
        temperature: r1(g.temperature),
        wind_speed: r1(g.wind_speed),
        precipitation: r1(g.precipitation),
        snowfall: r1(g.snowfall),
        condition: g.weather_condition ?? null,
        dome: g.dome === null || g.dome === undefined ? null : Number(g.dome) === 1,
      };
      return {
        game_id: Number(g.id),
        start_date: g.start_date ?? null,
        home_team: g.home_team,
        away_team: g.away_team,
        neutral_site: Number(g.neutral_site || 0) === 1,
        weather,
        // Precomputed so every consumer applies the same threshold instead of
        // each page inventing its own idea of "windy".
        weather_notable: weatherIsNotable({
          dome: g.dome, windSpeed: n(g.wind_speed), precipitation: n(g.precipitation),
          snowfall: n(g.snowfall), temperature: n(g.temperature),
        }),
        home_win_prob: g.home_win_prob === null || g.home_win_prob === undefined
          ? null : Math.round(Number(g.home_win_prob) * 1000) / 1000,
        spread: n(g.wp_spread),
        home_ats: atsRecord({ atsWins: n(g.home_ats_w), atsLosses: n(g.home_ats_l), atsPushes: n(g.home_ats_p) }),
        away_ats: atsRecord({ atsWins: n(g.away_ats_w), atsLosses: n(g.away_ats_l), atsPushes: n(g.away_ats_p) }),
        // Average points of cover. Negative means backing them lost money.
        home_cover_margin: r1(g.home_cover),
        away_cover_margin: r1(g.away_cover),
      };
    }),
  });
});
