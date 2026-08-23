# Front-end assets

The four pages are served from D1, out of the `app_assets` table, by
`src/index.ts`:

| Route     | `app_assets.name` | Source file          |
|-----------|-------------------|----------------------|
| `/`       | `dashboard`       | `web/dashboard.html` |
| `/picks`  | `pickem`          | `web/pickem.html`    |
| `/league` | `fantasy`         | `web/fantasy.html`   |
| `/scout`  | `scout`           | `web/scout.html`     |

Changing a page is a D1 write, not a `wrangler deploy` — but the edit belongs
**here**, not in the dashboard:

```
npm run pull          # bring live pages + schema into the repo
# ...edit web/*.html...
npm run push          # send them back (backs up every row first)
npm run pull:check    # confirm the round trip is clean
```

## `auth-block.html` — the shared sign-in

One sign-in for all four pages, injected into each immediately after `<body>`
at push time (and stored separately as `app_assets.cfb_auth`).

- Gates every page: pick your name from the list of people already in, or type
  a new one. There is no invite code to enter.
- Signing in calls **both** `POST /api/fantasy/join` and `POST /api/pickem/join`
  with the same name, so one person is one identity everywhere rather than a
  fantasy half and a pick'em half with different ids.
- Stores `localStorage.cfb_id` and mirrors it into the two legacy keys
  (`cfb_ff_id`, `cfb_pickem_id`) the older page scripts still read — which is
  why those pages needed no edits.
- The API still requires an invite code on join/picks/lineup calls, so the
  module holds it in the `CODE` constant and supplies it automatically. Users
  never see it. Note the practical effect: anyone with the URL can sign in.
- Anyone already joined under the old split setup is migrated silently on their
  next visit and never sees the login.
- Adds a "Signed in as X · Switch person · Sign out" bar to every page and
  hides the two now-redundant `#joinPanel` join forms.

Because `pull` strips the block and `push` re-injects it, `web/*.html` stays the
clean authored source — never edit the injected copy.
