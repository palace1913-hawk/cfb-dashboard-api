// D1 upsert helpers, one per table, shared by both the on-demand route
// handlers (single team/refresh) and the cron handlers (bulk refresh).
// Every table has a real primary key, so plain INSERT OR REPLACE is used
// throughout rather than hand-written ON CONFLICT clauses — these are
// cache tables, not systems of record, so a full-row replace on refresh is
// exactly the semantics we want.

function now() {
  return Math.floor(Date.now() / 1000);
}

// ---------- teams ----------
export async function upsertTeams(db: D1Database, teams: any[]) {
  const ts = now();
  const stmts = teams
    .filter((t) => t && t.id != null)
    .map((t) =>
      db
        .prepare(
          `INSERT OR REPLACE INTO teams (id, school, mascot, abbreviation, conference, classification, color, alt_color, logo_url, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          t.id,
          t.school ?? "",
          t.mascot ?? null,
          t.abbreviation ?? null,
          t.conference ?? null,
          t.classification ?? null,
          t.color ?? null,
          t.alt_color ?? null,
          Array.isArray(t.logos) && t.logos.length ? t.logos[0] : null,
          ts
        )
    );
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

// ---------- games ----------
export async function upsertGames(db: D1Database, games: any[]) {
  const ts = now();
  const stmts = games
    .filter((g) => g && g.id != null)
    .map((g) =>
      db
        .prepare(
          `INSERT OR REPLACE INTO games (
             id, season, week, season_type, start_date, start_time_tbd, completed,
             neutral_site, conference_game, venue, home_id, home_team, home_conference,
             home_points, home_postgame_win_prob, home_pregame_elo, home_postgame_elo,
             away_id, away_team, away_conference, away_points, away_postgame_win_prob,
             away_pregame_elo, away_postgame_elo, excitement_index, updated_at
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .bind(
          g.id,
          g.season ?? null,
          g.week ?? null,
          g.seasonType ?? g.season_type ?? "regular",
          g.startDate ?? g.start_date ?? null,
          g.startTimeTBD ? 1 : 0,
          g.completed ? 1 : 0,
          g.neutralSite ? 1 : 0,
          g.conferenceGame ? 1 : 0,
          g.venue ?? null,
          g.homeId ?? g.home_id ?? null,
          g.homeTeam ?? g.home_team ?? null,
          g.homeConference ?? null,
          g.homePoints ?? null,
          g.homePostgameWinProbability ?? null,
          g.homePregameElo ?? null,
          g.homePostgameElo ?? null,
          g.awayId ?? g.away_id ?? null,
          g.awayTeam ?? g.away_team ?? null,
          g.awayConference ?? null,
          g.awayPoints ?? null,
          g.awayPostgameWinProbability ?? null,
          g.awayPregameElo ?? null,
          g.awayPostgameElo ?? null,
          g.excitementIndex ?? null,
          ts
        )
    );
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

// ---------- betting ----------
export async function upsertBetting(db: D1Database, bettingGames: any[]) {
  const ts = now();
  const gameStmts: D1PreparedStatement[] = [];
  const lineStmts: D1PreparedStatement[] = [];

  for (const g of bettingGames) {
    if (!g || g.id == null) continue;
    gameStmts.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO betting_games (id, season, week, home_team, home_score, away_team, away_score, updated_at)
           VALUES (?,?,?,?,?,?,?,?)`
        )
        .bind(g.id, g.season ?? null, g.week ?? null, g.homeTeam ?? null, g.homeScore ?? null, g.awayTeam ?? null, g.awayScore ?? null, ts)
    );
    for (const line of g.lines || []) {
      lineStmts.push(
        db
          .prepare(
            `INSERT OR REPLACE INTO betting_lines (game_id, provider, spread, formatted_spread, over_under, home_moneyline, away_moneyline)
             VALUES (?,?,?,?,?,?,?)`
          )
          .bind(
            g.id,
            line.provider ?? "unknown",
            line.spread ?? null,
            line.formattedSpread ?? null,
            line.overUnder ?? null,
            line.homeMoneyline ?? null,
            line.awayMoneyline ?? null
          )
      );
    }
  }
  if (gameStmts.length) await db.batch(gameStmts);
  if (lineStmts.length) await db.batch(lineStmts);
  return { games: gameStmts.length, lines: lineStmts.length };
}

// ---------- rankings ----------
export async function upsertRankings(db: D1Database, pollWeeks: any[]) {
  const ts = now();
  const stmts: D1PreparedStatement[] = [];
  for (const pw of pollWeeks || []) {
    for (const poll of pw.polls || []) {
      for (const r of poll.ranks || []) {
        stmts.push(
          db
            .prepare(
              `INSERT OR REPLACE INTO poll_ranks (season, week, poll, is_final, rank, team_id, school, conference, first_place_votes, points, updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)`
            )
            .bind(
              pw.season,
              pw.week,
              poll.poll,
              poll.isFinal ? 1 : 0,
              r.rank,
              r.teamId ?? null,
              r.school,
              r.conference ?? null,
              r.firstPlaceVotes ?? 0,
              r.points ?? 0,
              ts
            )
        );
      }
    }
  }
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

// ---------- records ----------
export async function upsertRecords(db: D1Database, records: any[]) {
  const ts = now();
  const group = (r: any, key: string) => r?.[key] || {};
  const stmts = (records || [])
    .filter((r) => r && r.team)
    .map((r) => {
      const total = group(r, "total");
      const conf = group(r, "conferenceGames");
      const home = group(r, "homeGames");
      const away = group(r, "awayGames");
      const neutral = group(r, "neutralSiteGames");
      const reg = group(r, "regularSeason");
      const post = group(r, "postseason");
      return db
        .prepare(
          `INSERT OR REPLACE INTO team_records (
             season, team_id, team, classification, conference, expected_wins,
             total_games, total_wins, total_losses, total_ties,
             conf_games, conf_wins, conf_losses, conf_ties,
             home_games, home_wins, home_losses, home_ties,
             away_games, away_wins, away_losses, away_ties,
             neutral_games, neutral_wins, neutral_losses, neutral_ties,
             reg_games, reg_wins, reg_losses, reg_ties,
             post_games, post_wins, post_losses, post_ties,
             updated_at
           ) VALUES (?,?,?,?,?,?, ?,?,?,?, ?,?,?,?, ?,?,?,?, ?,?,?,?, ?,?,?,?, ?,?,?,?, ?,?,?,?, ?)`
        )
        .bind(
          r.year,
          r.teamId ?? null,
          r.team,
          r.classification ?? null,
          r.conference ?? null,
          r.expectedWins ?? null,
          total.games ?? null, total.wins ?? null, total.losses ?? null, total.ties ?? null,
          conf.games ?? null, conf.wins ?? null, conf.losses ?? null, conf.ties ?? null,
          home.games ?? null, home.wins ?? null, home.losses ?? null, home.ties ?? null,
          away.games ?? null, away.wins ?? null, away.losses ?? null, away.ties ?? null,
          neutral.games ?? null, neutral.wins ?? null, neutral.losses ?? null, neutral.ties ?? null,
          reg.games ?? null, reg.wins ?? null, reg.losses ?? null, reg.ties ?? null,
          post.games ?? null, post.wins ?? null, post.losses ?? null, post.ties ?? null,
          ts
        );
    });
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

// ---------- team_stats (flat EAV, mirrors CFBD's own shape) ----------
export async function upsertStats(db: D1Database, statRows: any[]) {
  const ts = now();
  const stmts = (statRows || [])
    .filter((s) => s && s.team && s.statName)
    .map((s) =>
      db
        .prepare(
          `INSERT OR REPLACE INTO team_stats (season, team, conference, stat_name, stat_value, updated_at)
           VALUES (?,?,?,?,?,?)`
        )
        .bind(s.season, s.team, s.conference ?? null, s.statName, Number(s.statValue) || 0, ts)
    );
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

// ---------- team_ppa ----------
export async function upsertPPA(db: D1Database, ppaRows: any[]) {
  const ts = now();
  const stmts = (ppaRows || [])
    .filter((p) => p && p.team)
    .map((p) =>
      db
        .prepare(
          `INSERT OR REPLACE INTO team_ppa (season, team, conference, off_overall_ppa, def_overall_ppa, offense_json, defense_json, updated_at)
           VALUES (?,?,?,?,?,?,?,?)`
        )
        .bind(
          p.season,
          p.team,
          p.conference ?? null,
          p.offense?.overall ?? null,
          p.defense?.overall ?? null,
          JSON.stringify(p.offense ?? {}),
          JSON.stringify(p.defense ?? {}),
          ts
        )
    );
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

// ---------- team_ratings (unified sp/elo/fpi/srs) ----------
export async function upsertRatings(db: D1Database, system: "sp" | "elo" | "fpi" | "srs", rows: any[]) {
  const ts = now();
  const extract = (r: any) => {
    if (system === "sp") return { rating: r.rating ?? null, ranking: r.ranking ?? null };
    if (system === "elo") return { rating: r.elo ?? null, ranking: null };
    if (system === "fpi") return { rating: r.fpi ?? null, ranking: null };
    return { rating: r.rating ?? null, ranking: r.ranking ?? null }; // srs
  };
  const stmts = (rows || [])
    .filter((r) => r && r.team)
    .map((r) => {
      const { rating, ranking } = extract(r);
      return db
        .prepare(
          `INSERT OR REPLACE INTO team_ratings (season, system, team, conference, rating, ranking, detail_json, updated_at)
           VALUES (?,?,?,?,?,?,?,?)`
        )
        .bind(r.year, system, r.team, r.conference ?? null, rating, ranking, JSON.stringify(r), ts);
    });
  if (stmts.length) await db.batch(stmts);

  // elo/fpi don't carry a server-side rank — backfill by sorting what we
  // just wrote so the leaderboard route never has to special-case it.
  if (system === "elo" || system === "fpi") {
    const season = rows[0]?.year;
    if (season != null) {
      const { results } = await db
        .prepare(`SELECT team FROM team_ratings WHERE season = ? AND system = ? ORDER BY rating DESC`)
        .bind(season, system)
        .all<{ team: string }>();
      const rankStmts = (results || []).map((row, i) =>
        db
          .prepare(`UPDATE team_ratings SET ranking = ? WHERE season = ? AND system = ? AND team = ?`)
          .bind(i + 1, season, system, row.team)
      );
      if (rankStmts.length) await db.batch(rankStmts);
    }
  }
  return stmts.length;
}

// ---------- recruiting ----------
export async function upsertRecruitingPlayers(db: D1Database, players: any[]) {
  const ts = now();
  const stmts = (players || [])
    .filter((p) => p && p.id != null)
    .map((p) =>
      db
        .prepare(
          `INSERT OR REPLACE INTO recruiting_players (id, year, ranking, name, school, committed_to, position, height, weight, stars, rating, city, state_province, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .bind(
          p.id,
          p.year,
          p.ranking ?? null,
          p.name,
          p.school ?? null,
          p.committedTo ?? null,
          p.position ?? null,
          p.height ?? null,
          p.weight ?? null,
          p.stars ?? null,
          p.rating ?? null,
          p.city ?? null,
          p.stateProvince ?? null,
          ts
        )
    );
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

export async function upsertRecruitingTeams(db: D1Database, teams: any[]) {
  const ts = now();
  const stmts = (teams || [])
    .filter((t) => t && t.team)
    .map((t) =>
      db
        .prepare(`INSERT OR REPLACE INTO recruiting_teams (year, rank, team, points, updated_at) VALUES (?,?,?,?,?)`)
        .bind(t.year, t.rank, t.team, t.points ?? null, ts)
    );
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

// ---------- matchups ----------
export function pairKey(team1: string, team2: string) {
  return [team1, team2].map((t) => t.trim().toLowerCase()).sort().join("|");
}

export async function upsertMatchup(db: D1Database, matchup: any) {
  const ts = now();
  await db
    .prepare(
      `INSERT OR REPLACE INTO matchups (pair_key, team1, team2, start_year, end_year, team1_wins, team2_wins, ties, games_json, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    )
    .bind(
      pairKey(matchup.team1, matchup.team2),
      matchup.team1,
      matchup.team2,
      matchup.startYear ?? null,
      matchup.endYear ?? null,
      matchup.team1Wins ?? 0,
      matchup.team2Wins ?? 0,
      matchup.ties ?? 0,
      JSON.stringify(matchup.games ?? []),
      ts
    )
    .run();
}

// ---------- scoreboard_live (cron-only writer) ----------
export async function replaceScoreboard(db: D1Database, games: any[]) {
  const ts = now();
  // purge anything not touched in >24h so old weeks don't linger forever
  await db.prepare(`DELETE FROM scoreboard_live WHERE updated_at < ?`).bind(ts - 24 * 3600).run();

  const stmts = (games || [])
    .filter((g) => g && g.id != null)
    .map((g) =>
      db
        .prepare(
          `INSERT OR REPLACE INTO scoreboard_live (
             id, season, week, season_type, start_date, status, period, clock,
             situation, possession, last_play, home_id, home_team, home_points, home_win_prob,
             away_id, away_team, away_points, away_win_prob, venue_json, weather_json, betting_json, updated_at
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .bind(
          g.id,
          g.season ?? null,
          g.week ?? null,
          g.seasonType ?? null,
          g.startDate ?? null,
          g.status ?? null,
          g.period ?? null,
          g.clock ?? null,
          g.situation ?? null,
          g.possession ?? null,
          g.lastPlay ?? null,
          g.homeTeam?.id ?? null,
          g.homeTeam?.name ?? null,
          g.homeTeam?.points ?? null,
          g.homeTeam?.winProbability ?? null,
          g.awayTeam?.id ?? null,
          g.awayTeam?.name ?? null,
          g.awayTeam?.points ?? null,
          g.awayTeam?.winProbability ?? null,
          JSON.stringify(g.venue ?? {}),
          JSON.stringify(g.weather ?? {}),
          JSON.stringify(g.betting ?? {}),
          ts
        )
    );
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}
