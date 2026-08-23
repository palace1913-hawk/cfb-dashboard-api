import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyResources, overallStatus, summarise, isCritical, STALE_GRACE, type MetaRow,
} from "../src/lib/health";

const NOW = 1_700_000_000;
const row = (o: Partial<MetaRow>): MetaRow => ({
  resource_key: "thing:1",
  last_refreshed_at: NOW,
  ttl_seconds: 3600,
  status: "ok",
  last_error: null,
  ...o,
});

test("classifyResources", async (t) => {
  await t.test("a fresh ok resource is ok", () => {
    const [r] = classifyResources([row({ last_refreshed_at: NOW - 60 })], NOW);
    assert.equal(r.severity, "ok");
    assert.equal(r.ageSeconds, 60);
    assert.equal(r.error, null);
  });

  await t.test("an error is an error no matter how recent", () => {
    // The failure mode this guards: judging health by age alone would call a
    // refresh that threw thirty seconds ago "fresh".
    const [r] = classifyResources(
      [row({ status: "error", last_error: "401 Unauthorized", last_refreshed_at: NOW - 30 })], NOW);
    assert.equal(r.severity, "error");
    assert.equal(r.error, "401 Unauthorized");
  });

  await t.test("staleness is the TTL times the grace multiplier, not the TTL", () => {
    // Boundaries are LITERAL seconds, not `3600 * STALE_GRACE`. Deriving them
    // from the constant under test makes the test move whenever the constant
    // does, so it would pass just as happily with a grace of 99 — which is the
    // same as having no staleness check at all.
    assert.equal(STALE_GRACE, 1.5, "these boundaries assume a 1.5x grace");

    const at4200 = classifyResources([row({ last_refreshed_at: NOW - 4200 })], NOW);  // 1.17x
    assert.equal(at4200[0].severity, "ok");

    const at5390 = classifyResources([row({ last_refreshed_at: NOW - 5390 })], NOW);  // 1.497x
    assert.equal(at5390[0].severity, "ok");

    const at5410 = classifyResources([row({ last_refreshed_at: NOW - 5410 })], NOW);  // 1.503x
    assert.equal(at5410[0].severity, "stale");

    const at9000 = classifyResources([row({ last_refreshed_at: NOW - 9000 })], NOW);  // 2.5x
    assert.equal(at9000[0].severity, "stale");
  });

  await t.test("a resource with no TTL is never called stale", () => {
    const [r] = classifyResources([row({ ttl_seconds: 0, last_refreshed_at: 0 })], NOW);
    assert.equal(r.severity, "ok");
  });

  await t.test("critical resources use their own deadline, not their TTL", () => {
    // betting has a 3h TTL but a 12h critical deadline: eight hours late is
    // past 3h*1.5 yet still inside the window we actually care about.
    const [r] = classifyResources(
      [row({ resource_key: "betting:2026:all", last_refreshed_at: NOW - 8 * 3600 })], NOW);
    assert.equal(r.critical, true);
    assert.equal(r.severity, "ok");
    const [late] = classifyResources(
      [row({ resource_key: "betting:2026:all", last_refreshed_at: NOW - 13 * 3600 })], NOW);
    assert.equal(late.severity, "stale");
  });

  await t.test("handles an empty table without throwing", () => {
    assert.deepEqual(classifyResources([], NOW), []);
    assert.deepEqual(classifyResources(null as any, NOW), []);
  });

  await t.test("a negative age is clamped rather than reported", () => {
    // Clock skew between D1 and the isolate should not produce "refreshed in
    // the future", which reads as a bug in the app rather than in the clock.
    const [r] = classifyResources([row({ last_refreshed_at: NOW + 500 })], NOW);
    assert.equal(r.ageSeconds, 0);
  });
});

test("isCritical", async (t) => {
  await t.test("matches the trailing wildcard", () => {
    assert.equal(isCritical("rankings:2026"), true);
    assert.equal(isCritical("betting:2026:all"), true);
    assert.equal(isCritical("adv:season:2026"), true);
  });
  await t.test("superseded per-query keys never escalate", () => {
    // These four have been in an error state since 11 Aug, from a call pattern
    // the app abandoned. Without this rule the health check reports "failing"
    // the moment it ships, for something nobody is going to fix.
    assert.equal(isCritical("rankings:2026&poll=AP Top 25"), false);
    assert.equal(isCritical("records:2026&conference=SEC"), false);
    // ...while the canonical key is still critical.
    assert.equal(isCritical("rankings:2026"), true);
    assert.equal(isCritical("records:2026"), true);
  });

  await t.test("does not match things that merely look similar", () => {
    assert.equal(isCritical("adv:games:2026:all"), false);
    assert.equal(isCritical("matchup:iowa|purdue"), false);
    assert.equal(isCritical("espn:news"), false);
  });
});

test("overallStatus", async (t) => {
  const mk = (key: string, status: string) =>
    row({ resource_key: key, status, last_refreshed_at: NOW });

  await t.test("all clear is ok", () => {
    assert.equal(overallStatus(classifyResources([mk("teams:all", "ok")], NOW)), "ok");
  });

  await t.test("a broken NON-critical resource is degraded, not failing", () => {
    // The ESPN endpoints are deliberately disabled and permanently in error.
    // If they escalated to "failing", the health check would be red forever
    // and everyone would stop looking at it.
    const rs = classifyResources([mk("espn:news", "error")], NOW);
    assert.equal(overallStatus(rs), "degraded");
  });

  await t.test("a broken critical resource is failing", () => {
    const rs = classifyResources([mk("betting:2026:all", "error")], NOW);
    assert.equal(overallStatus(rs), "failing");
  });

  await t.test("one critical failure outranks any number of minor ones", () => {
    const rs = classifyResources(
      [mk("espn:news", "error"), mk("espn:rosters", "error"), mk("rankings:2026", "error")], NOW);
    assert.equal(overallStatus(rs), "failing");
  });

  await t.test("the four stale legacy rows do not make the app look broken", () => {
    const legacy = classifyResources([
      row({ resource_key: "rankings:2026&poll=AP Top 25", status: "error" }),
      row({ resource_key: "records:2026&conference=SEC", status: "error" }),
      row({ resource_key: "records:2026&conference=Ivy", status: "error" }),
      row({ resource_key: "records:2026&conference=Conference USA", status: "error" }),
      row({ resource_key: "teams:all", status: "ok" }),
    ], NOW);
    assert.equal(overallStatus(legacy), "degraded");
    assert.equal(summarise(legacy).error, 4);   // still visible, just not alarming
  });

  await t.test("today's real outage would have been caught", () => {
    // The exact rows that sat in cache_meta this morning while three features
    // were dead and nothing said so.
    const real = classifyResources([
      row({ resource_key: "betting:2026:all", status: "error", last_error: "CFBD /games/betting failed: 404" }),
      row({ resource_key: "matchup:akron|toledo", status: "error", last_error: "401 Unauthorized" }),
      row({ resource_key: "teams:all", status: "ok" }),
    ], NOW);
    assert.equal(overallStatus(real), "failing");
    assert.equal(summarise(real).error, 2);
  });
});

test("summarise counts each severity exactly once", () => {
  const rs = classifyResources([
    row({ resource_key: "a", status: "ok" }),
    row({ resource_key: "b", status: "error" }),
    row({ resource_key: "c", last_refreshed_at: NOW - 999999 }),
  ], NOW);
  const c = summarise(rs);
  assert.equal(c.ok + c.stale + c.error, 3);
  assert.equal(c.error, 1);
  assert.equal(c.stale, 1);
  assert.equal(c.ok, 1);
});
