import { refreshRecruitingTeams, refreshRecruitingPlayers } from "../routes/recruiting";

export async function runRefreshRecruiting(env: Env) {
  const year = env.CFBD_SEASON;
  await refreshRecruitingTeams(env, year);

  const { results: favorites } = await env.DB.prepare(`SELECT team FROM favorite_teams`).all<{ team: string }>();
  for (const f of favorites || []) {
    try {
      await refreshRecruitingPlayers(env, year, f.team);
    } catch (e) {
      console.error(`[cron:recruiting] failed for ${f.team}:`, e);
    }
  }
  console.log(`[cron:recruiting] refreshed team rankings + ${favorites?.length ?? 0} favorites' players`);
}
