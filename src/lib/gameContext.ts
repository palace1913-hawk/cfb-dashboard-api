// Weather, against-the-spread records, and pregame win probability.
//
// Three cheap CFBD endpoints — one call a week each — that feed things this
// app already shows. Weather moves totals more than most inputs on the Pick'em
// slate; ATS records are the only honest way to read "good against the number"
// as opposed to "good"; pregame win probability is a second opinion on every
// pick, computed by someone else.
//
// Parsing is deliberately tolerant, in the same shape as lib/advanced.ts: every
// field is read through pick(), the untouched payload is kept in detail_json,
// and a renamed CFBD field costs one NULL column instead of the row.

import { cfbdFetch } from "./cfbd";
import { touch, markError } from "./cache";
import { pick } from "./advanced";

const nowSec = () => Math.floor(Date.now() / 1000);
const CHUNK = 50;

function str(v: any): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}
function bool(v: any): number | null {
  if (v === true) return 1;
  if (v === false) return 0;
  return null;
}

async function writeChunked(db: D1Database, stmts: D1PreparedStatement[], label: string): Promise<number> {
  let written = 0;
  for (let i = 0; i < stmts.length; i += CHUNK) {
    const slice = stmts.slice(i, i + CHUNK);
    try { await db.batch(slice); written += slice.length; }
    catch (e) { console.error(`[${label}] batch failed at ${i}:`, e); }
  }
  return written;
}

// ---------------------------------------------------------------- weather ---

export interface WeatherRow {
  gameId: number;
  season: number | null;
  week: number | null;
  temperature: number | null;
  dewPoint: number | null;
  humidity: number | null;
  precipitation: number | null;
  snowfall: number | null;
  windSpeed: number | null;
  windDirection: number | null;
  pressure: number | null;
  condition: string | null;
  dome: number | null;
}

export function mapWeather(row: any): WeatherRow | null {
  const gameId = pick(row, "id", "gameId", "game_id");
  if (gameId === null) return null;
  return {
    gameId,
    season: pick(row, "season"),
    week: pick(row, "week"),
    temperature: pick(row, "temperature", "temp"),
    dewPoint: pick(row, "dewPoint", "dew_point"),
    humidity: pick(row, "humidity"),
    precipitation: pick(row, "precipitation", "precip"),
    snowfall: pick(row, "snowfall", "snow"),
    windSpeed: pick(row, "windSpeed", "wind_speed"),
    windDirection: pick(row, "windDirection", "wind_direction"),
    pressure: pick(row, "pressure"),
    condition: str(row?.weatherCondition) ?? str(row?.weather_condition) ?? str(row?.condition) ?? null,
    dome: bool(row?.dome) ?? bool(row?.indoor) ?? null,
  };
}

/**
 * Is this game's weather worth mentioning?
 *
 * A dome is always quiet, and a mild day is not news. Surfacing every game's
 * temperature would bury the two games a week where the weather actually
 * matters. Thresholds are deliberately conservative: wind is the one that
 * moves totals, and 15 mph is roughly where it starts to.
 */
export function weatherIsNotable(w: {
  dome?: number | null; windSpeed?: number | null; precipitation?: number | null;
  snowfall?: number | null; temperature?: number | null;
}): boolean {
  if (w.dome === 1) return false;
  if ((w.windSpeed ?? 0) >= 15) return true;
  if ((w.precipitation ?? 0) > 0) return true;
  if ((w.snowfall ?? 0) > 0) return true;
  const t = w.temperature;
  if (t !== null && t !== undefined && (t <= 32 || t >= 90)) return true;
  return false;
}

export async function refreshWeather(env: Env, season: number | string, week?: number): Promise<number> {
  const year = String(season);
  const key = `weather:${year}:${week ?? "all"}`;
  try {
    const raw = await cfbdFetch<any[]>(env, "/games/weather", {
      year, week: week === undefined ? undefined : String(week), seasonType: "regular",
    });
    const list = Array.isArray(raw) ? raw : [];
    const rows = list.map(mapWeather).filter((r): r is WeatherRow => !!r);
    const ts = nowSec();
    const stmts = rows.map((r, i) => env.DB.prepare(
      `INSERT INTO game_weather (game_id, season, week, temperature, dew_point, humidity,
         precipitation, snowfall, wind_speed, wind_direction, pressure, weather_condition,
         dome, detail_json, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(game_id) DO UPDATE SET
         season=excluded.season, week=excluded.week, temperature=excluded.temperature,
         dew_point=excluded.dew_point, humidity=excluded.humidity,
         precipitation=excluded.precipitation, snowfall=excluded.snowfall,
         wind_speed=excluded.wind_speed, wind_direction=excluded.wind_direction,
         pressure=excluded.pressure, weather_condition=excluded.weather_condition,
         dome=excluded.dome, detail_json=excluded.detail_json, updated_at=excluded.updated_at`
    ).bind(r.gameId, r.season, r.week, r.temperature, r.dewPoint, r.humidity,
           r.precipitation, r.snowfall, r.windSpeed, r.windDirection, r.pressure,
           r.condition, r.dome, JSON.stringify(list[i] ?? {}), ts));
    const written = await writeChunked(env.DB, stmts, "weather");
    await touch(env.DB, key, 20 * 3600);
    console.log(`[weather] ${year} week ${week ?? "all"}: ${written}/${rows.length} games`);
    return written;
  } catch (e) {
    await markError(env.DB, key, e);
    throw e;
  }
}

// -------------------------------------------------------------------- ATS ---

export interface AtsRow {
  team: string;
  conference: string | null;
  games: number | null;
  atsWins: number | null;
  atsLosses: number | null;
  atsPushes: number | null;
  /** Average margin against the spread. Negative = a losing bet on average. */
  avgCoverMargin: number | null;
}

export function mapAts(row: any): AtsRow | null {
  const team = str(row?.team) ?? str(row?.school) ?? null;
  if (!team) return null;
  return {
    team,
    conference: str(row?.conference),
    games: pick(row, "games"),
    atsWins: pick(row, "atsWins", "ats_wins", "wins", "ats.wins"),
    atsLosses: pick(row, "atsLosses", "ats_losses", "losses", "ats.losses"),
    atsPushes: pick(row, "atsPushes", "ats_pushes", "pushes", "ats.pushes"),
    avgCoverMargin: pick(row, "avgCoverMargin", "avg_cover_margin", "coverMargin"),
  };
}

/** ATS record as a string, or null when the numbers are not there. */
export function atsRecord(r: { atsWins: number | null; atsLosses: number | null; atsPushes: number | null }): string | null {
  if (r.atsWins === null || r.atsLosses === null) return null;
  const push = r.atsPushes ?? 0;
  return push > 0 ? `${r.atsWins}-${r.atsLosses}-${push}` : `${r.atsWins}-${r.atsLosses}`;
}

export async function refreshAts(env: Env, season: number | string): Promise<number> {
  const year = String(season);
  const key = `ats:${year}`;
  try {
    const raw = await cfbdFetch<any[]>(env, "/teams/ats", { year });
    const list = Array.isArray(raw) ? raw : [];
    const rows = list.map(mapAts).filter((r): r is AtsRow => !!r);
    const ts = nowSec();
    const stmts = rows.map((r, i) => env.DB.prepare(
      `INSERT INTO team_ats (season, team, conference, games, ats_wins, ats_losses,
         ats_pushes, avg_cover_margin, detail_json, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(season, team) DO UPDATE SET
         conference=excluded.conference, games=excluded.games,
         ats_wins=excluded.ats_wins, ats_losses=excluded.ats_losses,
         ats_pushes=excluded.ats_pushes, avg_cover_margin=excluded.avg_cover_margin,
         detail_json=excluded.detail_json, updated_at=excluded.updated_at`
    ).bind(Number(year), r.team, r.conference, r.games, r.atsWins, r.atsLosses,
           r.atsPushes, r.avgCoverMargin, JSON.stringify(list[i] ?? {}), ts));
    const written = await writeChunked(env.DB, stmts, "ats");
    await touch(env.DB, key, 20 * 3600);
    console.log(`[ats] ${year}: ${written}/${rows.length} teams`);
    return written;
  } catch (e) {
    await markError(env.DB, key, e);
    throw e;
  }
}

// ------------------------------------------------- pregame win probability ---

export interface WpRow {
  gameId: number;
  season: number | null;
  week: number | null;
  homeTeam: string | null;
  awayTeam: string | null;
  spread: number | null;
  homeWinProb: number | null;
}

/**
 * CFBD reports this as `homeWinProb`, sometimes 0..1 and sometimes 0..100
 * depending on the endpoint. Anything above 1 is treated as a percentage —
 * a 65 stored as a probability would render as "6500%".
 */
export function normaliseProb(v: number | null): number | null {
  if (v === null) return null;
  if (v > 1 && v <= 100) return v / 100;
  if (v >= 0 && v <= 1) return v;
  return null;
}

export function mapWp(row: any): WpRow | null {
  const gameId = pick(row, "gameId", "game_id", "id");
  if (gameId === null) return null;
  return {
    gameId,
    season: pick(row, "season"),
    week: pick(row, "week"),
    homeTeam: str(row?.homeTeam) ?? str(row?.home_team) ?? null,
    awayTeam: str(row?.awayTeam) ?? str(row?.away_team) ?? null,
    spread: pick(row, "spread"),
    homeWinProb: normaliseProb(pick(row, "homeWinProb", "home_win_prob", "homeWinProbability")),
  };
}

export async function refreshPregameWp(env: Env, season: number | string, week?: number): Promise<number> {
  const year = String(season);
  const key = `wp:${year}:${week ?? "all"}`;
  try {
    const raw = await cfbdFetch<any[]>(env, "/metrics/wp/pregame", {
      year, week: week === undefined ? undefined : String(week), seasonType: "regular",
    });
    const list = Array.isArray(raw) ? raw : [];
    const rows = list.map(mapWp).filter((r): r is WpRow => !!r);
    const ts = nowSec();
    const stmts = rows.map((r, i) => env.DB.prepare(
      `INSERT INTO game_wp_pregame (game_id, season, week, home_team, away_team, spread,
         home_win_prob, detail_json, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(game_id) DO UPDATE SET
         season=excluded.season, week=excluded.week, home_team=excluded.home_team,
         away_team=excluded.away_team, spread=excluded.spread,
         home_win_prob=excluded.home_win_prob, detail_json=excluded.detail_json,
         updated_at=excluded.updated_at`
    ).bind(r.gameId, r.season, r.week, r.homeTeam, r.awayTeam, r.spread,
           r.homeWinProb, JSON.stringify(list[i] ?? {}), ts));
    const written = await writeChunked(env.DB, stmts, "wp");
    await touch(env.DB, key, 20 * 3600);
    console.log(`[wp] ${year} week ${week ?? "all"}: ${written}/${rows.length} games`);
    return written;
  } catch (e) {
    await markError(env.DB, key, e);
    throw e;
  }
}
