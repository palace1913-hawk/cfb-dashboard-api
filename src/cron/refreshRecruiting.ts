import { refreshRecruitingTeams, refreshRecruitingPlayers } from "../routes/recruiting";
import { refreshTransferPortal, linkPortalToScout } from "../lib/portal";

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

  // Transfer portal rides this cron: one extra CFBD call a week. The portal
  // opens in windows rather than trickling daily, so weekly is plenty, and the
  // value is the multi-season sequence rather than same-day news.
  try {
    const r = await refreshTransferPortal(env, Number(year));
    const linked = await linkPortalToScout(env, Number(year));
    console.log(`[cron:recruiting] portal: ${r.stored} rows, ${linked} linked to scouting players`);
  } catch (e) {
    console.error("[cron:recruiting] portal refresh failed:", e);
  }
}
