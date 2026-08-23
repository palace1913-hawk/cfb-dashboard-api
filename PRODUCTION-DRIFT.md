# Keeping the repo and production in sync

## What happened

On **2026-08-22** this repo was found to be *behind* the deployed Worker, and
deploying it as it stood would have broken favorites for everyone: the repo's
`favorites.ts` had no `manager_id` awareness, so it would have merged every
person's favorites into one shared list and let anyone delete anyone's teams.

Four independent signals, all the same root cause — the code that ran and the
code you would edit were different things:

1. `wrangler deploy` warned the service *"was last published via the Cloudflare
   Dashboard."*
2. The deployed bundle carried two source comments and a stray blank line that
   esbuild strips, and two functions lacked the `__name()` wrapper every other
   one had. No TypeScript source produces that — part of production had been
   patched in directly.
3. `schema.sql` defined 15 tables and was missing **every** `ff_*` table, plus
   `ff_queue`, `game_media` and `app_assets`. Its `favorite_teams` had no
   `manager_id` column at all.
4. Three of the four page HTMLs existed nowhere except rows in the `app_assets`
   table, versioned by hand as `dashboard_bak_20260817b`-style names.

**Resolved the same day.** The drifted files were rebuilt from the deployed
bundle (verified by transpiling them back through esbuild and diffing
token-for-token), reviewed, and deployed. `reconciled/` holds that snapshot and
can be deleted once you are satisfied.

## Preventing it happening again

The repo is now the source of truth, and two scripts keep it that way.

```
npm run pull          # live D1  ->  repo   (pages + schema)
npm run pull:check    # exit 1 if they differ. Costs a second.
npm run push          # repo     ->  live D1 (pages)
```

`pull` writes `web/*.html` for all four pages and dumps the **live**
`sqlite_master` into `schema.sql`, so that file reflects what is actually there
rather than what somebody remembered to write down. `push` sends the pages back,
backing up every live row first.

The two are exact inverses — `pull` strips the injected sign-in block, `push`
re-injects it — so running `pull:check` straight after a `push` reports no
changes. That round-trip property is what lets you trust that `web/*.html` is
what is running.

### The habit that matters

Run `npm run pull:check` before you deploy. If it exits non-zero, something
changed production without going through this repo, and you want to know that
*before* you overwrite it.

### The rule

**Never edit a Worker or a page in the Cloudflare dashboard.** That is what
created every problem above. Edit here, `npm test`, `npm run deploy`,
`npm run push`.
