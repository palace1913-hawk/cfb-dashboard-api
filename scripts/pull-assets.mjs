#!/usr/bin/env node
/**
 * Pulls the live state of D1 back into this repo, so the repo is the source of
 * truth instead of the database being it.
 *
 * This exists because of a real incident: on 2026-08-22 the deployed Worker
 * turned out to be AHEAD of this repo (it had last been published from the
 * Cloudflare dashboard), `schema.sql` was missing every ff_* table, and three
 * of the four page HTMLs existed nowhere except rows in `app_assets`. Deploying
 * the repo as it stood would have broken favorites for everyone.
 *
 * Run this whenever you suspect drift, and always before editing a page:
 *
 *   node scripts/pull-assets.mjs          # write web/*.html and schema.sql
 *   node scripts/pull-assets.mjs --check  # exit 1 if live differs from repo
 *
 * The --check form is the useful one — wire it into a pre-deploy habit and
 * drift becomes something you find out about in a second rather than a month.
 *
 * Pairs with push-assets.mjs, which goes the other way. The two are exact
 * inverses: pull strips the injected sign-in block, push re-injects it, so a
 * pull immediately after a push is a no-op.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DB = "cfb-dashboard-db";
const PAGES = ["dashboard", "pickem", "fantasy", "scout", "cfp", "how"];
const here = p => fileURLToPath(new URL(p, import.meta.url));
const checkOnly = process.argv.includes("--check");

// The sign-in block is injected into every page at push time. Strip it back out
// so web/*.html stays the clean authored source and the round trip is lossless.
const AUTH_START = "\n<!-- cfb-auth v";
const AUTH_END = "</script>\n";
function stripAuth(html) {
  const s = html.indexOf(AUTH_START);
  if (s < 0) return html;
  const js = html.indexOf('id="cfbAuthJs"', s);
  if (js < 0) return html;
  const e = html.indexOf(AUTH_END, js);
  if (e < 0) return html;
  return html.slice(0, s) + html.slice(e + AUTH_END.length);
}

function d1(sql) {
  // Collapse to ONE line before quoting. JSON.stringify turns a newline into a
  // literal backslash-n, which the shell passes through verbatim and SQLite
  // then rejects with "unrecognized token \\". Cost me a run to find.
  const oneLine = String(sql).replace(/\s+/g, " ").trim();
  const out = execSync(
    `npx wrangler d1 execute ${DB} --remote --json --command ${JSON.stringify(oneLine)}`,
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  );
  // wrangler prints update banners before the JSON; start at the first bracket.
  const i = out.search(/[[{]/);
  if (i < 0) throw new Error("no JSON in wrangler output:\n" + out.slice(0, 400));
  const parsed = JSON.parse(out.slice(i));
  const block = Array.isArray(parsed) ? parsed[0] : parsed;
  return block?.results ?? [];
}

let differences = 0;
function emit(path, content, label) {
  const full = here(path);
  const prev = existsSync(full) ? readFileSync(full, "utf8") : null;
  if (prev === content) { console.log(`  = ${label} unchanged`); return; }
  differences++;
  if (checkOnly) {
    const was = prev === null ? "absent from repo" : `${prev.length} chars`;
    console.log(`  ! ${label} DIFFERS (repo: ${was}, live: ${content.length} chars)`);
    return;
  }
  mkdirSync(here("../web/"), { recursive: true });
  writeFileSync(full, content);
  console.log(`  > ${label} written (${content.length} chars)`);
}

// ---- pages ---------------------------------------------------------------
console.log(`Pages (app_assets):`);
const marks = PAGES.map(() => "?").join(",");
const rows = d1(
  `SELECT name, content FROM app_assets WHERE name IN (${PAGES.map(p => `'${p}'`).join(",")})`
);
const seen = new Set();
for (const r of rows) {
  seen.add(r.name);
  emit(`../web/${r.name}.html`, stripAuth(String(r.content)), `web/${r.name}.html`);
}
for (const p of PAGES) if (!seen.has(p)) console.log(`  ? ${p} not present in app_assets`);

// The sign-in block itself lives in its own row and its own file.
const authRow = d1(`SELECT content FROM app_assets WHERE name = 'cfb_auth'`);
if (authRow[0]) emit("../web/auth-block.html", String(authRow[0].content), "web/auth-block.html");

// ---- schema --------------------------------------------------------------
// Dumped from sqlite_master so it reflects what is ACTUALLY there, not what
// somebody remembered to write down. Backup tables and Cloudflare's internal
// _cf_KV are excluded; everything else, including every ff_* and scout_* table,
// comes along.
console.log(`Schema (sqlite_master):`);
const objs = d1(
  `SELECT type, name, sql FROM sqlite_master
    WHERE sql IS NOT NULL
      AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE '%_bak_%'
    ORDER BY (type = 'index'), name`
);
const idempotent = sql => String(sql)
  .replace(/^CREATE TABLE\s+(?!IF NOT EXISTS)/i, "CREATE TABLE IF NOT EXISTS ")
  .replace(/^CREATE (UNIQUE )?INDEX\s+(?!IF NOT EXISTS)/i, (m, u) => `CREATE ${u || ""}INDEX IF NOT EXISTS `);

const tables = objs.filter(o => o.type === "table");
const indexes = objs.filter(o => o.type === "index");
const schema = [
  "-- Generated by scripts/pull-assets.mjs — a dump of the LIVE database.",
  "-- Do not hand-edit: re-run the script instead, or the file drifts again.",
  `-- ${tables.length} tables, ${indexes.length} indexes.`,
  "",
  ...tables.map(o => idempotent(o.sql).trimEnd() + ";\n"),
  ...indexes.map(o => idempotent(o.sql).trimEnd() + ";"),
  "",
].join("\n");
emit("../schema.sql", schema, "schema.sql");

console.log(
  differences === 0
    ? "\nIn sync — the repo matches the live database."
    : checkOnly
      ? `\nDRIFT: ${differences} file(s) differ from live. Run without --check to pull them in.`
      : `\n${differences} file(s) updated. Review the diff, then commit.`
);
if (checkOnly && differences > 0) process.exit(1);
