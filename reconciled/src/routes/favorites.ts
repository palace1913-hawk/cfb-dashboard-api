import { Hono } from "hono";

// Favorites used to be a single global list, back when the dashboard was a
// one-person tool. Now that the fantasy league gave everybody a manager
// identity, every favorite belongs to a manager — so each request has to say
// who is asking, and a missing/unknown manager_id is answered with an empty
// list plus a flag the UI uses to prompt for a name rather than an error.
export const favoritesRoute = new Hono<{ Bindings: Env }>();

favoritesRoute.get("/", async (c) => {
  const mid = c.req.query("manager_id") ? Number(c.req.query("manager_id")) : null;
  if (!mid) return c.json({ favorites: [], needsManager: true });

  // A manager id cached in the browser can outlive the row (the organizer can
  // remove managers), so verify it instead of silently returning nothing.
  const mgrRow = await c.env.DB.prepare(`SELECT id FROM ff_managers WHERE id = ?`).bind(mid).first<{ id: number }>();
  if (!mgrRow) return c.json({ favorites: [], needsManager: true, staleManager: true });

  const { results } = await c.env.DB
    .prepare(`SELECT * FROM favorite_teams WHERE manager_id = ? ORDER BY sort_order, added_at`)
    .bind(mid).all();
  return c.json({ favorites: results, manager_id: mid });
});

favoritesRoute.post("/", async (c) => {
  const body = await c.req.json<{ team: string; display_name?: string; manager_id?: number }>().catch(() => null);
  if (!body?.team) return c.json({ error: "team is required" }, 400);

  const mid = Number(body.manager_id);
  if (!mid) return c.json({ error: "Pick a manager name first — favorites belong to a person now." }, 400);

  const now = Math.floor(Date.now() / 1000);
  const maxOrder = await c.env.DB
    .prepare(`SELECT COALESCE(MAX(sort_order), -1) as m FROM favorite_teams WHERE manager_id = ?`)
    .bind(mid).first<{ m: number }>();

  try {
    await c.env.DB
      .prepare(`INSERT INTO favorite_teams (manager_id, team, display_name, sort_order, added_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(mid, body.team, body.display_name || body.team, (maxOrder?.m ?? -1) + 1, now)
      .run();
  } catch (e) {
    // UNIQUE (manager_id, team) -> already on THIS manager's list; treat as
    // success (idempotent). The constraint is per-manager, so two managers can
    // both favorite the same team.
    return c.json({ ok: true, note: "already a favorite" });
  }

  return c.json({ ok: true });
});

favoritesRoute.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const mid = c.req.query("manager_id") ? Number(c.req.query("manager_id")) : null;
  if (!mid) return c.json({ error: "manager_id required" }, 400);
  // Scoped delete: you can only drop rows off your own list, never someone else's.
  const r = await c.env.DB.prepare(`DELETE FROM favorite_teams WHERE id = ? AND manager_id = ?`).bind(id, mid).run();
  return c.json({ ok: true, removed: r?.meta?.changes ?? 0 });
});
