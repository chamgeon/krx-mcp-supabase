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
- **Thesis tracking designed** (plan.md → Phase 5; Phase 4 until 12-01): theses and reviews stored; the server serves "what's new" as data,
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
- One row per symbol, overwritten (`price` + `prev_close`). KIS for Korea: KOSPI/KOSDAQ and KRW/USD (real time),
  국고채 1–30년 (at 18:30, the day's final value).
- US from Yahoo Finance (yahoo-finance2). **Why:** every index wanted (KIS lacks the Dow and Russell 2000, Alpaca has
  no indices), yields and any stock, 1,000 symbols a call. Unofficial, personal use only. Delays per symbol in
  `us_quotes.delay_min`; gold and silver only as COMEX futures.
- Tracked US stocks: tickers mentioned in Telegram/X in the last 90 days (639) plus fixed ETFs.
- Sets, each its own job: `live` (5 min, Seoul FX hours), `bonds` (18:30), `us` (5 min, US session), `global`
  (10 min, always).
- MCP: `get_market_overview`, `get_us_quote(tickers)`. The report gained Markets and YouTube lines.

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
- Audit 11-28 (5 read-only agents): no data lost; the gaps were in what nobody would notice. Fixes in groups 1–3.
- `_shared` merged into `net.ts` (fetch with retries and timeouts, Apify) and `ops.ts` (runs, deadlines, source
  health). New timeouts: YouTube feed 5 s, KIS 10 s (none before). Per-run time budgets for youtube- and x-ingest.
- A wrong `x-ingest-secret` is now a failed run and alerts; before, a mismatch would have stopped every job silently.
- Report: runs counted against each job's cron, each source's newest item, KIS snapshot and stock counts, failures
  grouped by kind. The report is itself a recorded run, and its cleanups run first.
- X's per-account cap per run 50 → 100 (free unless used); a capped account is flagged in the report.

## 2026-11-30 — Audit group 2
- KRX: a first load that fails part-way is removed, so the day stays provisional and is retried. A day far below its
  neighbours' stock count isn't final.
- KIS token: a rejected token is replaced and the work run once more. Before, every run failed until it expired.
- Telegram: no-answer polls during an outage don't count toward a channel failing.
- X: an empty answer doesn't move `last_polled_at`, so posts a broken actor missed are asked for again.
- market-ingest: a failed trading-day check no longer loses the FX quote; `us_quotes` cleanup refuses to remove more
  than 20%; a bond value not dated today isn't stored (skipped on a holiday, an error on a trading day).

## 2026-11-30 — Audit group 3: retention, KRX schedule, Telegram in parallel
- Retention: `ingest_runs` 30 days (was 90); `cron.job_run_details` 7 days (14,243 rows, 9.4 MB since 10-11).
- KRX: KRX publishes ~08:00, so cron is now 08:00–10:30 KST, no request for today, newest day first. A weekday with
  no data is a holiday only once KRX has a later day (KIS's "not a trading day" was wrong once).
- Telegram: 4 channels polled at a time (one at a time hit the 60 s deadline at ~35 channels). Shipped with a race
  that polled channel "undefined" and alerted every few minutes (no data harmed); fixed, with a test.
- Decided not to do: an outside check that the report arrives; bursts over 100 posts between polls.

## 2026-11-30 — Cold calls: measured from Supabase's logs
- Supabase's logs show what a cold call costs: the gateway log has each request's upstream time and worker; the
  function log has a `booted` event per new worker. `tool_calls` alone can't: `latency_ms` starts at the handler.
- 11-23 → 11-30: 32% of forwarded requests started a Mumbai worker; Mumbai upstream p50 664 ms cold vs 123 warm.
- `tool_calls` now stores both workers' request and execution ids; `deno task cold-report [--hours N]` joins them
  with the logs on demand.
- `docs/network.pdf` rewritten: each stage from gateway to answer, and the number that shows it.

## 2026-12-01 — Call ids checked, BOK base rate, plan: hybrid search
- Call ids in `tool_calls` work (164 of 164 found in the gateway log). The function log tags every line with the
  worker's first request id, so `rpc` lines now carry their own (`rpc <request id> <method>`).
- First 21 h, p50: Mumbai upstream 710 ms cold vs 128 warm. Forwarded `subscriptions/listen` / `server/discover`
  each start a Mumbai worker.
- Closed: `live_prices` keeps 10 days (oldest 11-20); Yahoo gave no 429 over a full US session (108 of 108 runs);
  국고채 at 18:30 is final (11-27 matched KIS's close read on 11-30). Decided: no US 2Y.
- BOK base rate (`KRBASE`) from ECOS with the `bonds` set. ECOS's public `sample` key (sign-up unavailable; 10 rows a
  call is enough), `ECOS_API_KEY` overrides. ECOS lags ~2 days.
- Plan: hybrid search is Phase 4 (hand-picked events need choosing and re-gating, and still miss topics), thesis
  tracking Phase 5. Event clustering and a wiki pending validation.

## 2026-12-02 — Requests weighed: US ETF flows, hybrid search; validate before building
- US-listed ETF flows into Korean stocks (a user's request): pending validation, not built. **Why:** only USDKRW is
  in hand; the rest needs ~6–8 issuer parsers to maintain, and the need is unclear. Details in plan.md.
- Hybrid search (Phase 4): check demand with PBs first. **Why:** the case rests on 35 searches from 2 users. Ask
  about recent searches, and show 5 logged queries with embeddings next to today's results.
- Phases 4–5 written up for PBs (Claude doc, 9 assumptions to test). Build Phase 4 only if PBs search by topic and
  retry or give up; if they search by stock name, Phase 5 starts on tags alone.

## 2026-12-03 — YouTube: transcript language per channel
- A user's CNN channel got 0 of 12 transcripts: every channel was added with the default `ko`, so Apify was asked
  for Korean captions ("Available: en-US"). Set CNN to `en` in production.
- `add_youtube_channel` now guesses the language from the feed's titles (mostly Hangul → ko, kana → ja, else en),
  or takes `language`. Given for a collected channel, it replaces the channel's language and retries its waiting
  videos now. `list_youtube_channels` shows `transcript_language`.

## 2026-12-04 — YouTube: add a channel from a video link
- Users paste the video they're watching, not the channel. `resolveChannel` now takes watch?v=, youtu.be/,
  shorts/, live/ and embed/ links: YouTube's public oEmbed gives the video's `author_url` (the channel's @handle
  link), then the existing handle lookup. 2 fetches, no key. Missing or private video → "not a YouTube channel".

## 2026-12-04 — Gate v7: short posts are read with their images
- Image posts were judged blind: no text → noise without a call; a short caption ("딸원 1,320", "일본 현상황") often
  noise too. Last 7 days: 77 Telegram image-only, 33 Telegram short-caption and 5 X image-only posts labeled noise.
- `_shared/images.ts` (`getPostImages`): X from the stored pbs.twimg.com links (don't expire; `name=medium`);
  Telegram from the post's embed page at read time (`t.me/<ch>/<id>?embed=1`), since telesco.pe links expire
  (2-week-old ones 404; CDN max-age 3 h). One page has a whole album; a video gives its thumbnail. At most 4 images.
- The gate sends the images (base64, before the text) for posts with media and ≤ 50 characters of text
  (`IMAGE_TEXT_MAX`); a failed fetch gates on the text alone. Companies named only in an image count when the
  image is about them, not every logo (a media-bias chart got ~55 media companies before that rule).
- Dry run on 6 noise posts: 3 charts/screenshots → market, 2 chatter → noise, an image-only stock table → 18 KR stocks.
  ~1.3–2.2k input tokens a post (vs ~1k text-only).
- Re-gated last week's 100 media posts labeled noise (≤ 50 characters): Telegram 83 of 95 → market (26 with
  stock tags, mostly image-only stock tables), X 1 of 5 (the 4 left are Bespoke's "Quote of the Day" cards).

## 2026-12-04 — get_post_images: the model can look at a post's images
- Feeds only say a post has images (`has_media`, X `images` links), which most MCP clients never open.
  `get_post_images(post)` takes a t.me or x.com link and returns the images (≤ 4, a video's thumbnail) as MCP
  image content, one post at a time, never in feeds (size).
- Telegram: any public channel. The embed page comes through telegram-ingest's new `?embed=<channel>/<id>` relay
  in Seoul (same rules as `?page`; falls back to a direct fetch), because Telegram hides some channels from Mumbai.
  The CDN files are fetched from Mumbai directly: works in production. X: collected posts only (stored links).
- Embed-page fixtures are gitignored like the others: `deno task fixtures embed`; without them those tests skip.

## Open
- Cold calls: a cold Mumbai worker costs ~+540 ms, of which the boot is ~110 ms. After a few days of calls with ids,
  `deno task cold-report --hours 96`, then time the token check (it fetches the auth keys on a worker's first
  request) and the first query cold vs warm; if they dominate, keep the keys in the worker and warm the connection
  in parallel. Also answer forwarded `subscriptions/listen` / `server/discover` on the landing copy?
- Cold calls, set aside: a keep-warm ping (workers are short-lived anyway: p50 2 requests each). Moving to
  `us-east-1` removes the hop; weigh it by the report's "landing − Mumbai".
- `screen_stocks`' cold SQL (1.3–1.9 s vs ~0.25 s warm): `explain (analyze, buffers)` after idle. Re-measure PERF-1 /
  PERF-6 with warm and after-idle calls apart.
- Load benchmark (`bench:load`, not built): 1 → 50 concurrent calls, read-only tools, short runs.
