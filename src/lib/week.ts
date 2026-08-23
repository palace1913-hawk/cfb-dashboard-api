// Rough estimate of the current CFBD regular-season week from the calendar
// date. This is intentionally approximate (CFBD's actual week boundaries
// shift slightly year to year) — it's only used to scope the scoreboard
// cron's "is there a live game window right now" check and the betting/live
// crons' default week param, never for anything the user sees directly (the
// rankings/scoreboard/betting routes always read whatever week is actually
// in the data CFBD returned, not this estimate).
export function estimateCurrentWeek(seasonYear: number, at: Date = new Date()): number {
  // Regular season typically kicks off the last Saturday of August.
  const seasonStart = new Date(Date.UTC(seasonYear, 7, 23)); // Aug 23
  const diffDays = (at.getTime() - seasonStart.getTime()) / 86_400_000;
  if (diffDays < 0) return 1;
  const week = Math.floor(diffDays / 7) + 1;
  return Math.min(Math.max(week, 1), 15);
}
