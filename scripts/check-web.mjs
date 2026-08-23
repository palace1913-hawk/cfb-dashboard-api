#!/usr/bin/env node
/**
 * Static checks for the pages in web/. No browser, no network — runs in about
 * a second, so there is no excuse for skipping it.
 *
 * These exist because of a real bug: a new function named loadLive() silently
 * replaced an existing loadLive(), JavaScript said nothing, and the Rankings
 * board broke in production. Check 2 below catches exactly that.
 *
 *   node scripts/check-web.mjs
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = p => fileURLToPath(new URL(p, import.meta.url));
const PAGES = ["dashboard", "pickem", "fantasy", "scout", "cfp", "how"];

// Elements each page must still have. Not exhaustive — just the ones whose
// disappearance means a feature is gone rather than merely restyled.
const REQUIRED_IDS = {
  dashboard: ["scoreboardStrip", "favoritesGrid", "rankingsList", "healthStrip", "healthDetail"],
  fantasy:   ["tab-rank", "tab-draft", "tab-team", "tab-matchup", "tab-live", "tab-standings",
              "liveArea", "liveRosterArea", "liveMatchupPick"],
  scout:     ["tab-watch", "tab-hot", "tab-top", "tab-adj", "tab-find",
              "adjUnderBody", "adjOverBody"],
  pickem:    [],
  cfp:       [],
  how:       [],
};

let failures = 0;
const fail = (page, msg) => { console.error(`  ✗ [${page}] ${msg}`); failures++; };

function scripts(html) {
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
}

for (const page of PAGES) {
  const path = here(`../web/${page}.html`);
  if (!existsSync(path)) { fail(page, "file missing"); continue; }
  const html = readFileSync(path, "utf8");
  const problems = failures;

  // 1. Every inline script must parse. A syntax error here takes the whole
  //    page down, and the only symptom is a blank panel.
  scripts(html).forEach((src, i) => {
    try { new Function(src); }
    catch (e) { fail(page, `script #${i} does not parse: ${e.message}`); }
  });

  // 2. No duplicate top-level declarations. THE loadLive() BUG.
  const seen = new Map();
  const decl = /^(?:async\s+)?function\s+([A-Za-z0-9_$]+)|^(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=/gm;
  let m;
  while ((m = decl.exec(html)) !== null) {
    const name = m[1] || m[2];
    const line = html.slice(0, m.index).split("\n").length;
    if (seen.has(name)) fail(page, `duplicate top-level declaration "${name}" at lines ${seen.get(name)} and ${line}`);
    else seen.set(name, line);
  }

  // 3. Required elements still present.
  for (const id of REQUIRED_IDS[page] || []) {
    if (!html.includes(`id="${id}"`)) fail(page, `missing required element #${id}`);
  }

  // 4. Every element looked up by a literal id must exist somewhere in the
  //    page. Catches typos and elements deleted out from under their code.
  //    Dynamic lookups (template literals) are skipped: they cannot be
  //    resolved statically and are not what this is for.
  const ids = new Set([...html.matchAll(/id="([A-Za-z0-9_-]+)"/g)].map(x => x[1]));
  const lookups = new Set([
    ...[...html.matchAll(/\bel\(\s*"([A-Za-z0-9_-]+)"\s*\)/g)].map(x => x[1]),
    ...[...html.matchAll(/getElementById\(\s*"([A-Za-z0-9_-]+)"\s*\)/g)].map(x => x[1]),
  ]);
  for (const id of lookups) {
    if (!ids.has(id)) fail(page, `looks up #${id}, which no element defines`);
  }

  // 5. The shared sign-in block is injected by push-assets.mjs, so a page that
  //    already carries it would end up with two copies of the same script.
  const authCount = (html.match(/cfbAuthJs/g) || []).length;
  if (authCount > 1) fail(page, `carries the auth block ${authCount} times`);

  if (failures === problems) console.log(`  ✓ ${page}`);
}

if (failures) {
  console.error(`\n${failures} problem${failures === 1 ? "" : "s"} found in web/.`);
  process.exit(1);
}
console.log("\nweb/ checks passed.");
