/**
 * Page smoke tests.
 *
 * Every worker test in this repo checks logic that never touches a browser.
 * The one bug that reached production on 23 Aug 2026 was in a page — a
 * duplicate function name — and no test could have caught it, because there
 * were no page tests.
 *
 * These load each real page in Chromium against a stubbed API, click through
 * every tab, and fail on any console error or unhandled exception.
 *
 *   node --test tests/web/smoke.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { stubFor } from "./stub-api.mjs";

// Playwright is NOT a dependency of this project on purpose: installing it
// pulls a ~130 MB browser, which is a heavy thing to force on anyone running
// `npm install` to fix a typo. CI installs it and runs these; locally they
// skip with a message unless you have asked for them.
//
//   npm i --no-save playwright && npx playwright install chromium
let chromium = null;
try { ({ chromium } = await import("playwright")); } catch (e) { /* handled below */ }

const here = p => fileURLToPath(new URL(p, import.meta.url));
const auth = readFileSync(here("../../web/auth-block.html"), "utf8");

const withAuth = html => html.includes("cfbAuthJs") ? html : html.replace("<body>", "<body>" + auth);

// The identity shape auth-block.html's valid() accepts. Without this every
// page renders the sign-in gate and the test asserts nothing.
const IDENTITY = {
  name: "Rick",
  manager: { id: 1, name: "Rick" },
  player: { id: 1, name: "Rick" },
};

const PAGES = [
  { name: "dashboard", tabs: [], must: ["scoreboardStrip", "favoritesGrid"] },
  { name: "fantasy",   tabs: ["rank", "draft", "team", "matchup", "live", "standings"], must: ["tab-live"] },
  { name: "scout",     tabs: ["watch", "hot", "top", "adj", "find"], must: ["tab-adj"] },
  { name: "pickem",    tabs: ["picks", "leaderboard", "results"], must: ["gamesList"] },
  { name: "cfp",       tabs: [], must: [] },
  { name: "how",       tabs: [], must: [] },
];

function serve(pageName) {
  const html = withAuth(readFileSync(here(`../../web/${pageName}.html`), "utf8"));
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith("/api/")) {
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(stubFor(req.url)));
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
  });
  return new Promise(resolve => srv.listen(0, () => resolve({ srv, port: srv.address().port })));
}

// Console noise that is expected and not a defect.
const IGNORE = [
  /favicon/i,
  /Failed to load resource/i,
];

if (!chromium) {
  test("page smoke tests", { skip: "playwright not installed — run: npm i --no-save playwright && npx playwright install chromium" }, () => {});
}

for (const page of (chromium ? PAGES : [])) {
  test(`page: ${page.name}`, async (t) => {
    const { srv, port } = await serve(page.name);
    const browser = await chromium.launch();
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    const errors = [];
    p.on("pageerror", e => errors.push(`pageerror: ${e.message}`));
    p.on("console", m => {
      if (m.type() !== "error") return;
      const text = m.text();
      if (!IGNORE.some(re => re.test(text))) errors.push(`console: ${text}`);
    });
    await p.addInitScript(id => {
      try {
        localStorage.setItem("cfb_id", JSON.stringify(id));
        localStorage.setItem("cfb_ff_id", JSON.stringify({ code: "DYNASTY26", manager: id.manager }));
        localStorage.setItem("cfb_pickem_id", JSON.stringify({ code: "DYNASTY26", player: id.player }));
      } catch (e) {}
    }, IDENTITY);

    try {
      await p.goto(`http://localhost:${port}/${page.name}`, { waitUntil: "networkidle", timeout: 30000 });
      await p.waitForTimeout(500);

      await t.test("loads without the sign-in gate", async () => {
        const gated = await p.evaluate(() => document.documentElement.classList.contains("cfb-gate"));
        assert.equal(gated, false, "page fell back to the sign-in gate — identity was rejected");
      });

      await t.test("required elements exist", async () => {
        for (const id of page.must) {
          assert.ok(await p.$(`#${id}`), `missing #${id}`);
        }
      });

      if (page.tabs.length) {
        await t.test("every tab opens and paints something", async () => {
          for (const tab of page.tabs) {
            const clicked = await p.evaluate(t2 => {
              const b = document.querySelector(`.tab-btn[data-tab="${t2}"]`);
              if (!b) return false;
              b.click();
              return true;
            }, tab);
            assert.ok(clicked, `no tab button for "${tab}"`);
            await p.waitForTimeout(350);
            const panel = await p.$(`#tab-${tab}`);
            assert.ok(panel, `no panel #tab-${tab}`);
            assert.equal(
              await panel.evaluate(e => e.classList.contains("hidden")), false,
              `#tab-${tab} stayed hidden after its button was clicked`);
            const text = (await panel.evaluate(e => e.innerText || "")).trim();
            assert.ok(text.length > 0, `#tab-${tab} rendered nothing at all`);
          }
        });
      }

      if (page.name === "pickem") {
        await t.test("the slate shows weather, market probability and ATS", async () => {
          await p.evaluate(() => {
            const b = document.querySelector('.tab-btn[data-tab="picks"]');
            if (b) b.click();
          });
          await p.waitForTimeout(600);
          const strip = await p.$eval("#gamesList", e => e.innerText).catch(() => "");
          assert.match(strip, /mph wind/, "no weather chip");
          assert.match(strip, /market:/, "no win-probability chip");
          assert.match(strip, /ATS/, "no ATS chip");
          assert.match(strip, /Alabama 94%/, "probability not stated from the favoured side");
          assert.match(strip, /\(-0\.9\)/, "cover margin lost its sign");
        });
      }

      await t.test("no console errors or unhandled exceptions", () => {
        assert.deepEqual(errors, [], `page reported:\n  ${errors.join("\n  ")}`);
      });
    } finally {
      await browser.close();
      srv.close();
    }
  });
}
