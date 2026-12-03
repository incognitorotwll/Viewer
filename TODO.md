# TODO / roadmap

## Progress bar: real request counts for date-range queries

**Status:** open — flagged 2026-12-03.

**Problem.** With From/To dates selected, `fetchUserFromApi()` deliberately skips
`fetchUserSummary()` because its totals describe the whole account, not the
selected window. `updateApiProgress()` therefore has no denominator and falls
back to an asymptotic estimate that creeps toward 90% regardless of real work.
The bar currently reflects items downloaded, not how much of the range remains.

**Goal.** For range queries, compute the number of requests the download will
need and show completed / required requests in the status bar, with the bar
percentage derived from pages rather than item counts.

**Approach.**

1. Count items in the range per type using the aggregate endpoint:
   `/api/posts/search/aggregate?aggregate=created_utc&frequency=year&author=…&after=…&before=…`
   (plus the comments equivalent), summing buckets. Two extra requests.
2. `totalPages = ceil(rangePosts / 100) + ceil(rangeComments / 100)`
   (`limit` = 100, `ArcticApiClient.PAGE_LIMIT`).
3. Make `_paginatedFetch()` report `requestsMade` / `pagesCompleted`, and let
   `updateApiProgress()` compute `percent = requestsMade / totalRequests`.
4. Surface both numbers in `#apiProgressText`, e.g.
   `Fetching posts — request 3 of 12 (214 items)`.

**Caveats.**
- Aggregate queries can time out for very active accounts or wide ranges; on
  failure, fall back to today's estimate rather than blocking the download.
- Adds two requests even for narrow ranges.
- The unfiltered path can keep using `users/search` totals, which are cheaper.

**Findings (verified against the live API, 2026-12-03).**
- The endpoint returns `{"data":[{"created_utc":"2004-12-31T23:00:00.000Z","count":"382"}, …]}`;
  `count` is a **string**, and buckets sit at local midnight (`23:00Z`), so the
  first/last buckets can leak slightly past the requested `after`/`before`.
- Posts aggregate works for `author=spez` over 2005–2009.
- Comments aggregate **times out (422)** for `spez` even on a two-year window,
  but works for a low-volume account (`PresidentObama`). Treat it as
  best-effort: if either count fails, still show the number of requests made
  (which needs no denominator) and keep the bar indeterminate.

**Files.** `js/app.js` (`fetchUserFromApi`, `updateApiProgress`),
`js/arcticApi.js` (`fetchUserHistory`, `_paginatedFetch`, a new range-count helper).
