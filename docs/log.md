# Design Log

What was done and why. Oldest first; new entries go at the bottom.

## 2026-10-11 — Architecture
- Supabase free plan only: scheduled Edge Functions load Postgres, one Edge Function serves it over MCP. All numbers
  come from SQL/TS; the LLM is client-side only. **Why:** no cost, reproducible numbers.
- Each user registers their own KRX key. **Why:** KRX's terms forbid passing the data on.
- A secret `?key=` URL and RLS with no policies (service role only). **Why:** Edge Functions have no MCP auth.

## 2026-10-11 — `screen_stocks` performance
- Covering index `daily_prices_screen_idx` read through a `materialized` CTE; window functions over ~21 days only;
  60/120-day highs only when asked. **Why:** PostgREST's 8 s timeout; ~350k random heap reads timed out.

## 2026-10-29 — Intraday data from KIS
- `kis-ingest` snapshots the whole market every 5 min and after the close; KRX's official data replaces it the next
  morning; tools return `data_status`. **Why:** KRX publishes a day only the next morning.
- Stock list, market, 소속부, 상장주식수 carried forward from the previous day (KIS has no whole-market endpoint).
  The KIS token is cached in `kis_token` (KIS rate-limits issuance).
- Zero high/low = missing; an untraded stock is never a breakout. **Why:** KRX reports halted stocks with 0 high/low.

## 2026-11-10 — Plan pivot
- Telegram data became Phase 1; DART and valuation to the backlog; knowledge graph and hypothesis backtesting dropped.
  **Why:** the PB interview (insight comes from experts on Telegram; PBs don't want AI "insight"). See `docs/plan.md`.

## 2026-11-13 — Login, Telegram, live/history split
- **Decided:** OAuth login (Supabase Auth, Google only; Kakao dropped: its email consent needs a 비즈 앱), not
  per-user keys. Server asks only for `offline_access` (refresh tokens). Consent page on GitHub Pages (Supabase serves
  HTML as plain text). The shared `?key=` URL still works, logged as `shared_key`.
- `tool_calls` (user, client, tool, args, ok/error, latency, size) via one wrapper around `registerTool`, inserted
  after the response. **Why:** go/no-go decisions need real usage.
- Index cleanup: dropped `daily_prices_date_rate_idx`, `REINDEX` of the screen index (DB 553 → 268 MB).
- KRX key had expired unnoticed for two weeks: `krx-ingest` now returns 500 when a day fails (it returned 200).
- KIS rows go to `live_prices`, KRX rows to `daily_prices`, readers use the `prices` view. **Why:** 5-minute rewrites
  bloated the big table's index. `trading_days` (trigger-synced) feeds `available_dates` (the view counted 742k rows
  per call, ~3 s cold). `list_available_dates(limit)` → `check_available_dates(date?)`.
- Telegram: public channels read from the `t.me/s/<name>` preview (no account needed; private ones would need
  Telethon), stored in `telegram_messages`, collection shared (one row per channel, cap 50), per-user follows in
  `user_channels` (`get/set/update_my_channels`); the feed defaults to the user's channels. Added on demand with
  `add_telegram_channel` (~30-day backfill). Polled every 5 min; the feed answers from stored posts.
- Stay on the free plan (DB 279/500 MB); upgrade when PBs return weekly or the DB passes ~400 MB. Weekly encrypted
  GitHub Action backup of `public` and `auth` (35 days).

## 2026-11-16 — Tests, fixtures, validation
- Backup workflow pins the Supabase CLI (3.1.0); `latest` hit GitHub's rate limit.
- Three suites: `deno task test` (unit), `test:db` (local stack: SQL, views, triggers), `test:mcp` (every tool over
  HTTP with the MCP client). Seed with made-up stocks (9000xx) shaped per signal. Correctness and contract only; latency
  comes from `tool_calls`. A test checks `screen_stocks` (SQL) and `analyze()` (TS) agree on every metric.
- That test found new listings: `analyze()` now averages the days that exist (`avg_prior_days`, `SHORT_HISTORY`).
- Local login: `PUBLIC_SUPABASE_URL` for the issuer (local tokens are issued for 127.0.0.1, the function sees
  kong:8000). Tests use `supabase/tests/functions.env` (dummy keys) and never reach KIS, KRX or t.me.
- `deno task fixtures` saves real responses for parser tests; gitignored (public repo, KRX terms, third-party posts),
  so those tests are skipped without them.
- Ingest validation (`_shared/validate.ts`): row counts, fields, unique codes, OHLC order, 등락률 ±30%; >1% bad rows
  refuses the batch (500, nothing written). Telegram pages where <80% of posts parse are errors; stored text is never
  replaced with empty text. **Why:** a format change yields nulls, not exceptions.
- `deno task bench` (production, read-only tools, args mirroring real calls, unlogged via the shared key + `krx-bench/`
  User-Agent, timings in `_meta`). `tool_calls.timings`: per-step `[{step, start, ms}]` via `step()`.

## 2026-11-16/17 — Latency: region forwarding and fewer queries
- Every DB round trip took ~650–800 ms: the database is in `ap-south-1`, Edge Functions run near the caller (Claude's
  are `us-east-1`). `mcp` now forwards a tool request once to its copy in `DB_REGION` (`x-region`; never loops; falls
  back to local on failure). The handshake (`initialize`, `tools/list`, `ping`) is answered where it lands. Real feed
  1,510 → 517 ms, movers 2,131 → 209 ms. Ingest functions were unaffected (pg_cron runs in Mumbai).
- `tool_calls.landed_in`, `forward_ms`, `handled_in` measure the hop (one-way, NTP clocks); `client` restored for
  forwarded calls (the runtime had appended its own User-Agent).
- Fewer sequential queries: the day's status comes from its `available_dates` row; parallel steps where independent.
  A removed query saves ~40 ms; two in parallel only ~20 ms. `screen_stocks` on a no-data day errors like movers.
- KIS token read at time 0 and cached in memory; a rejected token re-reads Postgres once. Rate-limit waits on the
  live quote are recorded (`kis_rate_limited`); none seen so far.
- Cold calls: a new worker's first DB connection costs ~300–550 ms, start-up ~350 ms; free-plan workers live ≤ 150 s,
  so occasional calls always pay it (~+0.8–1 s). **Decided:** accept it for now (one routine and a few sessions;
  Claude's generation dwarfs it). Options if needed: keep-warm ping or moving to `us-east-1`.
- CI: `deno task check` and `deno task test` on every push (Deno 2.9.8, fixture tests skipped).
- `round()` in `analyze()` fixed to round like Postgres (1.005 → 1.01, halves away from zero), found via seeded
  edge-case stocks (rounding boundary, tie at the high, halted inside the window).
- `config push` is remote-only in CLI v3 and not needed (`verify_jwt` comes from `[functions.*]` at deploy).

## 2026-11-18 — Ingest runs, alerts, daily report
- `ingest_runs`: every run records itself through `monitored()` (`_shared/ops.ts`). **Why:** pg_cron reports
  "succeeded" for any sent request; failures were invisible. A failed run alerts on Telegram, at most once per job per
  hour. Rows are written at start (`ok = null`) and completed at the end; a run still running after 180 s is marked
  failed and alerted by the next run (`sweepKilled`). HTML error pages are reduced to their `<title>`.
- `pipeline-report` at 18:00 KST: KIS snapshots, KRX, Telegram, failing channels, failed runs per job; deletes runs
  older than 90 days. Telegram channel alerts fire only when a channel starts failing or recovers.
- `docs/requirements.md`: functional requirements mapped to tests, non-functional targets with baselines.
  `deno task bench:cold` (150 s between calls): cold calls cost +2.2–3.5 s end to end vs ~0.3 s warm; PERF-7 fails for
  8 of 10 tools; server-side targets hold except `screen_stocks`.
- Telegram backfill moved after the response (`EdgeRuntime.waitUntil`), progress saved per page, resumed by the cron
  if a worker dies. Adding a channel: 13.6–21.6 s → ~2 s. Feed/search say when a channel is still filling.
- KIS slowdown (calls 5–7× slower, two runs killed at 150 s): kis-ingest now calls 5 at a time at 8/s and runs in Seoul
  (`x-region: ap-northeast-2`): runs 29–115 s → 16–22 s. `kisGet` retries a request with no answer twice. krx-ingest
  also runs in Seoul with markets in parallel (loading run 126 → 46 s).
- `get_telegram_feed` shares `limit` round-robin across channels (`telegram_feed` SQL function), today's posts first.
- Telegram tagging: 15 nickname aliases for large caps; codes with letters (0001A0).
- **Re-scoped:** self-hosted for the operator and a small closed group (2 people), not a public service. **Why:** KRX's
  and KIS's terms are for personal use. `ALLOWED_USERS` gates logins (fails closed). `?key=` is the operator's.
- Every import pinned to an exact version, `deno.lock` frozen. To update: change the version, check with
  `--frozen=false`, test, commit both.

## 2026-11-19 — 수능 day, after-market, Telegram gate
- On 수능 day KRX opened at 10:00; KIS reported the pre-open auction's expected prices as today. kis-ingest now skips a
  run where most stocks are in the pre-open auction (`hour_cls_code` B). Since 2026-09-14 KRX runs a continuous
  after-market (16:00–20:00): `live_prices.close` is the latest price, KRX's 종가 is only in `daily_prices`. The KIS vs
  KRX close comparison was removed (they are meant to differ). After-hours runs at 17:05–20:05; `live_prices` days
  older than 10 days are deleted by pipeline-report. Checked: KIS's after-market rows follow real trades, `close −
  change` = the previous official close.
- `get_stock_history`: stock fields once, `days` max 120 (250 days returned 66 KB, over SIZE-2).
- `analyze_stock`'s ~1.1 s: token lookup after idle (~400 ms) + a new KIS connection (~650 ms; 125–152 ms reused).
- `tool_calls` kept without retention.
- **Telegram gate:** telegram-ingest sends new posts to Claude Haiku (prompt v5, `_shared/gate.ts`): label
  (market/noise), checked KR codes, `us_tickers`, `events`. 40 posts a run; `gated_at = null` re-gates (edit trigger;
  a new event re-gates the posts in its window only). Noise hidden unless `include_noise`. `us_symbols` from Nasdaq
  Trader, refreshed daily. New tools `find_us_stock`, `list_telegram_events`. The name matcher left production. The
  report has a gate line (posts, noise share, cost). Events are offered only to posts inside their window.
- Deploy lesson: `supabase db push` targets the local stack in CLI v3; production is `--remote` (now in CLAUDE.md).

## 2026-11-20 — Telegram from Seoul, YouTube, X, thesis design
- @stockbot was redirected to a stub page from Mumbai only (a per-country restriction). t.me is now fetched from Seoul:
  telegram-ingest runs there, and `mcp` fetches pages through its `?page=` relay (`TG_REGION`). The parser also reads
  `media_supported_cont` text, link previews and polls; 50 posts stored blank were recovered. A gate schema with
  `maxItems: 0` (no events in window) was rejected by structured outputs; such posts now get no `events` field.
- **YouTube:** transcripts from Apify (`apihq/youtube-transcript-scraper`, $0.003 each; YouTube's caption files
  refuse cloud IPs), new uploads from each channel's RSS feed. `youtube-ingest` every 5 min; a missing transcript is
  retried 15 min … 8 h, given up 48 h after upload. Four channels. MCP tools: add/list/follow channels,
  `list_youtube_videos`, `get_youtube_transcript` (parts of ~6,000 characters with `next_from_seconds`, or passages
  around a `query`; live streams reach 80–200k characters).
- **X:** `xquik/x-tweet-scraper` on Apify ($0.15 per 1,000 posts; X's API is pay-per-use). `x-ingest` every 5 min, one
  run for all accounts; tools add/list/follow and `get_x_feed` (≤ 64 KB). A failed run no longer moves
  `last_polled_at`. Bios and follower counts stored from the posts' author data. X posts gated like Telegram's.
- **Thesis tracking designed** (plan.md → Phase 4): theses and reviews stored; the server serves "what's new" as data,
  the calling LLM judges and records (`record_thesis_review`). No server-side model.

## 2026-11-21 — Telegram fetch timeouts
- Each page attempt has a 10 s timeout and one retry. When t.me itself is down, every channel stalls (10 × ~21 s), so
  polling stops after 2 channels in a row with no answer, and no channel starts after 60 s (`poll_stopped`, one alert).

## 2026-11-26 — Pipeline check; `daily_prices_screen_idx` dropped
- `thekobeissiletter` (Telegram's FAKE badge, preview off since 11-23) failed every run: set `active = false` (posts
  kept). The YouTube failures of 11-23 were an Apify outage (07:32–12:47 UTC); nothing lost.
- Dropped the 67 MB covering index (same key as the pkey; only `screen_stocks` needed its columns, 8 calls in a week).
  Checked first with production EXPLAINs: the `materialized` CTE keeps a pkey range read at 21–120-day windows
  (without it the planner picks `daily_prices_code_date_idx` from ~60 days). After: DB 321 → 254 MB, the default screen
  1.5–1.9 → 0.63 s; but two simultaneous 120-day screens hit the 8 s timeout, so `avg_days`, `sideways_days`,
  `volatility_days` are capped at 60 in the MCP schema (no real call used more than 20). Rollback: re-create the index
  (`20261011000002_screen_stocks_volume.sql`).

## 2026-11-26 — Market data: `market_quotes`, `us_quotes`, `market-ingest`
- One row per symbol, overwritten (`price` + `prev_close`; change is computed). KIS for Korean data only:
  KOSPI/KOSDAQ (real time), KRW/USD (`FX@KRW`, real time, probed 13:08–13:11), 국고채 1–30년 (fetched at 18:30 for
  the day's final value). Values rounded to the unit (KIS sends `1344.2999`).
- US from Yahoo Finance via yahoo-finance2 (`jsr:@gadicc/yahoo-finance2@4.0.5`). **Why:** real index values for every
  index wanted (KIS lacks the Dow and Russell 2000; Alpaca has no indices), yields, and any stock; one `quote()` call
  takes 1,000 symbols. Unofficial and "personal use only". The first run from Supabase (Seoul) got all 651 tickers, no
  429. Stated delays: S&P 500, Dow, Nasdaq, SOX real time; Russell, VIX, yields 15 min; stocks 15 (Nasdaq) or 20 (NYSE)
  min; ETFs 0 or 15 (`us_quotes.delay_min`). Gold and silver only as COMEX front-month futures (no spot on Yahoo),
  10 min delayed; Bitcoin real time.
- Tracked US stocks: tickers mentioned in Telegram/X posts in the last 90 days that exist in `us_symbols` (639; Nasdaq
  65% of mentions, NYSE 35%), plus fixed ETFs (`FIXED_ETFS` in `market-ingest/us.ts`). A ticker that drops out is
  deleted. Gate mistakes that are real tickers come along (`ANT`).
- Sets, each its own job in `ingest_runs` (own alert throttle): `live` (KRW/USD every 5 min 09:01–01:56 KST, plus
  KOSPI/KOSDAQ 09:00–15:40), `bonds` (18:30), `us` (every 5 min 22:03–06:58 KST, US indices, yields, stocks), `global`
  (gold, silver, Bitcoin every 10 min, every day). Cron jobs in `sql/cron.example.sql`.
- MCP: `get_market_overview` (KR/US indices, FX, KR bonds, US yields, commodities, crypto) and `get_us_quote(tickers)`
  (stored quotes only; `not_tracked` / `unknown` for the rest).
- The daily report has a `Markets` line (each set expected on the days it runs) and a YouTube line (polls, new videos,
  transcripts, videos waiting for captions). YouTube transcripts stay ungated: every channel is a market channel.

## 2026-11-26 — Telegram chunks (built, not deployed)
- Posts over 1,500 characters (10% of posts, half of all text) are split by `_shared/chunk.ts`, one item per chunk;
  the post's headers, bullets and paragraphs decide the cuts. On all 238 long posts: 4,167 chunks, median 98 chars.
- **Decided:** a chunk stores only its text and tags (`telegram_chunks`); its post's metadata says where it's from.
- Gate v6 tags each chunk in the same call; the post keeps the union. Filtered feeds show only matching chunks.
- A dry run on 10 real posts led to word-aware name matching (비자 matched inside 소비자) and tagging companies the
  model calls unlisted when the name exactly matches a US listing (Anthropic → ANT; v5 never tagged it).
- **Decided:** no YouTube chunking; transcripts are different data, and paging plus `query` are enough.

## 2026-11-27 — Pipeline check; YouTube feed retries; digest parts' own tags
- Since 04:32 UTC the YouTube RSS feed answers 503 now and then, from any IP (3 of 12 tries from a home connection
  too). Each 503 was a channel failure: an alert, then the channel skipped for an hour (all 4 by 07:17; a 07:09 upload
  waited for the next try). Nothing lost: the feed lists the newest 15.
- `fetchFeed` now tries a 5xx or network error 3 times, 1.5 s apart. A channel counts as failing only after 3 bad
  polls in a row (`FAILING_AFTER`): then it is retried hourly and its failures alert. A first or second failure is only
  recorded (on the channel, and in the run's `results`).
- Checked: Telegram chunks are live (migration and both functions deployed 11-26; 4,345 chunks on 244 of 246 long
  posts, the other 2 came out as one part, which stores none; all posts gated, v6 since 11-26). Filtered feeds show
  only the matching part. KRW/USD updates in the evening session (1344.7 → 1343.2 → 1344.4, 20:00–01:00 KST). The
  18:00 report has its `Markets` and YouTube lines (confirmed by the operator).
- A filtered feed's digest shown as parts now lists the parts' own stocks, tickers and events, not the whole post's
  (`ehdwl/11341`: one Anthropic paragraph had 45 tickers). On the 64 chunked `anthropic-ipo` posts: 1,349 → 312.

## 2026-11-28 — The 18:00 report read only 1,000 runs
- The 11-27 report said "KIS: 28 snapshots today, last 11:20"; there were 78, the last at 17:05, all ok. It read
  `ingest_runs` with `.limit(5000)`, but PostgREST answers at most 1,000 rows (Supabase's `max_rows`) and doesn't say it
  cut. Since the market sets (11-26) a report window has ~1,400 runs (11-25 → 26: 1,017, 11-26 → 27: 1,406), so every
  line missed the runs after the 1,000th (11:24 KST on 11-27). Data itself was complete.
- The report now pages (`allRows`, moved to `_shared/rows.ts`; market-ingest and telegram-ingest had a copy each).
- Deployed: `youtube-ingest` and `mcp` 11-27 16:52 KST, `pipeline-report` 11-28 10:30 (checked against the code). Since
  then, YouTube: 211 runs, 1 alert (07:57 UTC, channels already at 2 failures before the deploy), all channels at 0.

## 2026-11-30 — Audit group 1: shared upstream code, the report checks the schedule
- Audit 11-28: 5 read-only agents (Sonnet, 435K tokens), one per pipeline and one for monitoring. No data lost; the
  gaps are in what nobody would notice. Findings in `## Open` (groups 2–3).
- Shared: `_shared/fetch.ts` (`fetchRetry`: timeout per try, network errors and optionally 5xx retried), `apify.ts`
  (one actor call, 402 = out of credit), `deadline.ts`, `sources.ts` (failing after 3 bad polls in a row, then
  hourly; Telegram and YouTube had their own copies). New timeouts: YouTube feed 5 s a try (none before), KIS 10 s
  (none before).
- Run budgets: youtube-ingest polls no channel after 25 s and starts transcripts only before 30 s; x-ingest does one
  backfill per run, polls only before 30 s (an actor run takes up to 110 s), gate stops at 125 s.
- A 401 with a wrong `x-ingest-secret` is a failed run and alerts (no header: still ignored). Before, a secret
  mismatch would have stopped every job silently.
- Report: runs vs each job's cron (`expectedRuns`; matched the real counts on 11-27/28/29 exactly), newest ok run for
  all-day jobs, an X line and X gate, each source's newest item (Telegram 6 h, X 24 h, YouTube 72 h, US prices 16 h),
  KIS snapshots vs 78 and its stock count vs KRX's, failures grouped by kind. The report is now a run itself
  (`pipeline-report`, ok = sent), and its cleanups run first. Its first run shows "pipeline-report 0 of 1" once.
- `market-ingest`'s mentioned-ticker paging orders by a unique key (`ts` had ties across the 1,000-row page).
- The flaky `refreshUsSymbols` DB test: it assumed the seed was fresh; a day after `supabase start` it wasn't.
- X's per-account cap per run 50 → 100 (~6 days of the busiest account; paid per post returned, so free unless used).
  Each run records `items` returned and `capped` accounts; the report warns on a capped account (its oldest posts in a
  long gap may be missing: the answer is newest first and the next poll starts after it). Not done: catching up.
- `_shared` 14 → 9 modules: `net.ts` (errors, fetch, apify: calling upstreams), `ops.ts` (+ rows, deadline, sources:
  what every run uses). `chunk.ts` stays shared (only Telegram uses it now; X and YouTube may later).

## 2026-11-30 — Audit group 2
- Deploy check: all 8 functions deployed 14:49–14:50 KST, the same code as commit `1c3c408` (33 files). First 15 min:
  every finished run ok, no 401s, nothing deferred. Not seen yet: an X post gated with v6.
- KRX: a day's first load that fails part-way is removed again (`krx-ingest/write.ts`), so it stays provisional and is
  retried. A day far below its neighbours' stock count (`fullDays`, < 90% of the most) isn't final for the retries,
  and kis-ingest takes its stock list from the latest full day.
- KIS token: `withKisToken` replaces a rejected token (by one another function renewed, else a new one) and runs the
  work once more; kis-ingest and market-ingest use it. Before, a rejected token failed every run until it expired.
- Telegram: polls with no answer during an outage (`poll_stopped: unreachable`) don't count toward failing. One
  channel that alone keeps getting no answer still does.
- X: an empty answer doesn't move `last_polled_at` (`kept_since`): posts a quietly broken actor missed are asked for
  again. Free while accounts are quiet (paid per post returned).
- market-ingest: a failed KOSPI trading-day check no longer loses the FX quote; the `us_quotes` cleanup refuses to
  remove more than 20% (or when < 90% of mentioned tickers are listed: `cleanup_skipped`; real removals were ≤ 12 of
  ~690); a bond value not dated today isn't stored: skipped on a holiday, an error on a trading day (KOSPI's value
  date says which).
- Not done (decided): catching up an X account that hit the per-run cap; it's flagged in the report.

## 2026-11-30 — Audit group 3: retention, KRX schedule, Telegram in parallel
- `ingest_runs` kept 30 days (was 90; recent failures are what's looked at), and a new pg_cron job,
  `cron-history-cleanup` (18:20 KST), keeps 7 days of `cron.job_run_details` (14,243 rows, 9.4 MB since 10-11).
- KRX: the 07:00/07:30 runs never found the day (KRX publishes ~08:00), and the 08:00 run also asked for today, which
  is never there in the morning: 20–35 s of its 50–79 s. Now: cron 08:00–10:30 KST (`0,30 23,0-1 * * *`, applied),
  no today, newest day first, 2 at a time, none started after 110 s (`deferred`). A weekday with no data at all is
  a holiday once KRX has a later day (KIS's "not a trading day" alone isn't trusted: wrong once, a day would be
  skipped for good).
- Telegram: 4 channels polled at a time (one after another reached the 60 s deadline at ~35 channels; 50 allowed).
  The outage rule counts in the order channels finish. Deployed with a race (16:05–): a worker checked a channel was
  left, paused 300 ms, then read past the end of the list, so runs polled a channel "undefined", failed, and alerted
  "channel undefined started failing" every few minutes (no data harmed: every real channel was polled). Fixed: a
  worker takes its channel before the pause; a test with pauses and 4 workers fails on the old loop.
- Decided not to do: an outside check that the report arrives (the operator watches for it); Telegram bursts of
  more than 100 posts between polls (5 pages of 20: ~30 h of the busiest channel).

## 2026-11-30 — Cold calls: measured from Supabase's logs
- Supabase's logs already record what a cold call costs: the gateway log has each request's upstream time
  (`x-envoy-upstream-service-time`) and worker (`execution_id`); the function log has a `booted` event with the request
  that started the worker (1,228 of 1,229 boots match a request). Read 24 h per query, at most 1,000 rows; on 11-30
  they still went back to 10-11 (the function's first weeks), so retention isn't the limit yet.
- 11-23 → 11-30: 32% of forwarded requests started a Mumbai worker (boot p50 108 ms); Mumbai upstream p50 664 ms cold vs
  123 ms warm. `tool_calls` alone can't show it: `latency_ms` starts at the tool handler, and the landing worker's
  start-up is in no column. Request ids are readable in the worker (`sb-request-id`, `SB_EXECUTION_ID`; checked with
  a one-off deploy, reverted).
- `tool_calls` now stores both workers' request and execution ids (the landing copy passes its own in headers), and
  Mumbai logs one `rpc <method> [tool]` line per forwarded request (never arguments). `deno task cold-report
  [--hours N]` joins them on demand; no scheduled job.
- Unexplained: 1,789 forwarded requests vs 1,174 `tool_calls` rows in the same week, nearly all tool-call sized.
- `docs/network.pdf` rewritten (source `docs/network.html`): each stage from gateway to answer, and the number that
  shows it.

## 2026-12-01 — Call ids checked; rpc lines carry their request id
- Ids work: all 164 calls since the 11-30 09:00 UTC deploy have the four ids, all found in the gateway log; cold/warm
  from boot events is right (the boot line's request_id is the request that started the worker).
- But the function log stamps every line a worker writes with its first request's id (one worker's 8 `rpc` lines all
  carried the boot request's), so report section 4 named the wrong method. `rpc` lines are now
  `rpc <request id> <method> [tool]`; the report reads the id from the text and skips older lines.
- First 21 h (p50, ms): Mumbai upstream 710 cold vs 128 warm; landing in us-east-1 1,315 cold vs 709 warm.
  Forwarded non-tool methods (`subscriptions/listen` about every 2.5 min in bursts, `server/discover`) each started
  a Mumbai worker.
- `live_prices` cleanup checked: after the 11-30 18:00 report the oldest day is 11-20 (8 days, ~2,771 rows each).
- Yahoo over a full US session (Mon 11-30, 13:03–21:58 UTC): 108 of 108 `us` runs ok, every run stored every tracked
  symbol (749–777) and all 10 market values, no 429. `global` 144 a day, none failed since 11-26.
- 국고채 at 18:30 is final: 11-27's six stored values equal KIS's previous close read on 11-30. Runs 11-26/27/30 all
  had the day's value by 18:30.
- **Decided:** no US 2Y (the only source considered, Treasury.gov, is daily). US yields stay 13W/5Y/10Y/30Y.
- BOK base rate added (`KRBASE`): ECOS table 722Y001 item 0101000, daily series, fetched with the `bonds` set at
  18:30. **Why the `sample` key:** ECOS sign-up unavailable (12-01); it allows 10 rows per call, and 10 days are asked.
  A registered key goes in `ECOS_API_KEY`. ECOS runs ~2 days behind (12-01: newest 11-29; the 11-26 hike to 3.25%
  shows from 11-26). `prev_close` = the day before, like other rows. `get_market_overview` lists it as `bok_base_rate`,
  apart from the bonds.

## Open
- Cold calls, first: a new worker's own first-request work. A cold Mumbai worker costs ~+540 ms (upstream p50 664 vs
  123 ms), of which the logged boot is ~110 ms, so trimming imports alone can't do much (except lazy imports on the
  landing copy, which only forwards). The rest: pre-boot (platform), the token check (`createRemoteJWKSet` fetches
  the auth keys on a new worker's first request; cost not measured) and the first PostgREST connection.
  After a few days of calls with ids (from 11-30 09:00 UTC): `deno task cold-report --hours 96`, then
  1. time the token check and log it with the `rpc` line;
  2. compare the first query step in `timings`, cold vs warm;
  3. if they dominate: keys held in the worker (no fetch), and a trivial query started on arrival in parallel with
     the token check.
  Also: the 615 forwarded requests without a `tool_calls` row (report section 4, `rpc` lines; correct only for
  requests after the 12-01 deploy). Likely candidates: `subscriptions/listen`, `server/discover`; if so, answer them
  on the landing copy (`LOCAL_METHODS`) and save a hop and a Mumbai cold start each.
- Cold calls, set aside (revisit only if the above falls short): a keep-warm ping is unlikely to hold. Workers are
  short-lived even under steady traffic (11-23 → 11-30: p50 2 requests each, none served requests over more than 74 s),
  a live worker doesn't mean the next call reaches it, it must cover two regions, and cold calls are mostly the
  unattended routine. Moving to `us-east-1` removes the hop and the landing worker; weigh it by report section 2's
  "landing − Mumbai" once there's data.
- Also `screen_stocks`' cold SQL (1.3–1.9 s vs ~0.25 s warm): `explain (analyze, buffers)` after idle. PERF-1 / PERF-6
  need re-measuring with warm and after-idle calls apart (`deno task bench --region us-east-1`, after 15:30).
- Load benchmark (`bench:load`, not built): latency and errors at 1 → 50 concurrent calls, read-only tools, operator
  key, short runs.
