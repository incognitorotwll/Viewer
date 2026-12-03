# Reddit Activity Viewer

A zero-build static page for browsing a Reddit account's posts and comments. It can
load Arctic Shift exports you already downloaded, or fetch an account directly from
the [Arctic Shift API](https://github.com/ArthurHeitmann/arctic_shift/tree/master/api).

Everything runs in the browser — no backend, no bundler.

## Run it

```bash
# any static file server works
npx serve .
# or: python -m http.server 8080
```

Then open `index.html` through that server. Serving over HTTP (rather than opening
`file://`) is recommended so API requests are treated as normal web requests.

## Features

- **Upload** `.jsonl` / `.json` / `.txt` / `.csv` Arctic Shift exports (multiple files,
  one user at a time).
- **Fetch by username** from the Arctic Shift API.
- **Date range** — set `From` / `To` to download only activity inside that window.
  Dates use your local time zone; empty fields mean "no bound".
- **Detect Range** — one cheap call to `/api/users/search` returns the account's
  earliest/latest post and comment, plus post/comment totals, and seeds the date
  inputs with that window.
- **Filters** — type, subreddit, free-text search (both the feed search and the top
  nav search), and sorting by date or score.
- **Save to Folder** — writes the loaded items as JSON Lines via the File System
  Access API (Chromium browsers only).
- Light/dark theme, persisted in `localStorage`.

## Tests

```bash
npm install
npm test
```

The suite uses Node's test runner and jsdom:

- `tests/parser.test.mjs` — JSONL / JSON / CSV parsing, quoted fields, CRLF,
  export round-trips.
- `tests/api.test.mjs` — pagination, date-range parameters, retry behaviour
  (network calls are stubbed).
- `tests/dom.test.mjs` — real DOM: filter chips, sorting, nav search, badge markup,
  date-range plumbing, range detection and validation.

## Notes and limitations

- The API is a free community service with dynamic rate limits and query timeouts.
  Large accounts over a wide range may time out; narrow the range and retry.
- Pagination walks forward with an exclusive `created_utc` cursor. If more than 100
  items from one account share the exact same second, the boundary second can be
  skipped — negligible for normal accounts.
- `/api/users/search` metadata is updated infrequently, so detected totals/ranges can
  lag behind live data.
- The viewer holds one user's data at a time; loading files from a different user
  replaces the current session.
