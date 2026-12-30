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

## 2026-12-04 — Telegram groups can't be collected
- @hanaguru (채널전략팀 [하나증권 리서치], 765 members) was refused: it's a group, and Telegram gives groups no
  t.me/s web preview (t.me/s/hanaguru → 302), public or not. t.me/<name> says "members" for a group, "subscribers"
  for a channel. Reading one would need the Telegram API with a member account (MTProto): not worth it for now.
- `add_telegram_channel`'s no-preview error and description now name groups, and point to a linked channel.

## 2026-12-04 — Corpus search, experiment step 0: the test set for chunk size
- `scripts/corpus_exp.ts` (`deno task corpus …`), data in `experiments/corpus/`. Snapshot 2026-12-04 05:20 UTC:
  3,973 Telegram posts and 671 X posts outside noise, 98 transcripts → 4,742 Markdown documents.
- Judging units: a post ≤ 280 characters is one; longer posts are cut at paragraphs and bullets (≤ 280); transcripts
  in 30 s windows. 33,341 units. Chunks are unions of whole units: s300 / s600 / s1200 (transcripts 1 / 2 / 4 min)
  → 20.5k / 11.4k / 7.5k chunks.
- 50 queries: 15 logged (the retry pairs, concept searches; their `since` kept), 25 Sonnet-written from a passage of
  a long document (13 transcripts, 12 long Telegram posts; Korean questions, cross-lingual, keywords), 10 filtered
  (a stock and a week).
- Pool: top 30 of substring, trigram, ticker filter and voyage-4 at each size (via MongoDB Atlas: `MONGODB_API_KEY`,
  9M tokens of the 200M free) → 9,327 units, judged by Sonnet 5.5 (0 / 1 / 2) for $5.73.
- Checks: every written query's source passage and every filtered query's source post was pooled and judged
  relevant. 초전도 has no relevant post in its period (none mentions it): it's left out of scoring.
- Transcripts are 2% of documents but 54% of the text and ~half of the units, pool and relevant units. Per
  character they carry about half as much (grade-2 units per 1k chars: Telegram 0.93, X 1.41, YouTube 0.54; filler
  words 5.6% vs 0.4%).

## 2026-12-04 — Corpus search, experiment step 1: chunk size → 600 characters (tentative)
- One size for every source: transcripts are now cut by characters too (30 s units merged up to the size, like
  posts), not by time (a "1-minute" chunk ran 150–1,300 characters). Re-embedded (9M free tokens); re-pooled to the
  biggest budget's depth; 2,222 newly seen units judged ($1.48; Sonnet total $7.38 so far).
- Metric: unit recall at a reading budget (3k / 6k / 12k characters; 6k ≈ what one search_telegram call returns
  today: 10–18 KB), mean over 49 queries. Each result's metadata counts against the budget (channel, time, link, a
  video's title, ≤ 5 stocks: ~160–230 characters): without it, small chunks show their extra results for free.
- Result (any relevant / grade 2): 6k: 300 → 33.5 / 48.7, 600 → 33.4 / 48.8, 1,200 → 33.3 / 44.3; 600 is best or
  tied at 3k and 12k too. Without the metadata cost 300 led by ~3 points; with a flat 150 it tied 600. Every size
  reads 94–99% of the budget. Posts and transcripts agree (checked separately).
- 600 for the tie-breaks the metric can't see: more context around each hit, fewer fragments per result list,
  13k chunks vs 23k (rows, and step 3's summary calls). 600 characters ≈ 330 voyage tokens (corpus: 1.8 characters
  a token). 28% of Telegram posts are over 600 (76% of the text); split posts give a median of 2 chunks.
- From step 2 on, labels are per chunk: changing the size later means judging step 2 again.
- Seen in samples: post chunks hold one or two complete items; transcript chunks hold 0–3 facts among filler,
  Korean auto-captions garble names (헤맥, 윤나일), and YouTube has no gate (a CNN Epstein segment, ad reads are in
  the corpus). Posts are all gated (noise left out).
- To decide (2026-12-05): (1) one pipeline for posts and transcripts, or per type (and filings later)? (2) freeze
  600 for good? (3) budgets and chunk size in tokens rather than characters (Korean packs ~2× the information of
  English per character)? (4) with dense 600-character chunks, are context summaries worth it?
- Decided: (3) yes. Step 1 is re-run in tokens (Claude's, as the caller pays them): sizes 150 to 700 tokens in steps
  of 50 (12 sizes, ~36M free Voyage tokens), budgets and each result's metadata in tokens, budgets from today's
  search responses converted to tokens. Read the curve's shape with a paired bootstrap interval (49 queries can't
  separate neighbours 50 tokens apart); among sizes within noise of the best, the largest. The units and labels
  stay; the winner is then frozen for good.

## 2026-12-05 — US pre-market and after-hours prices
- Yahoo's quote() answer already had them (`preMarketPrice` / `postMarketPrice` and times); we stored only the regular
  session. `us_quotes` gets `ext_session` / `ext_price` / `ext_time`: the newer of the two that traded after the
  regular session's last trade, null during the session. `get_us_quote` returns it as `extended`, with its change from
  the regular price (12-04: NVDA closed 138.81, after-hours 133.63, −3.7%).
- `market-ingest-us` now runs 08–23 UTC Mon–Fri plus 00 UTC Tue–Sat (`market-ingest-us-late`): pre-market to the end
  of after-hours, 04:00–20:00 ET, in winter and summer time. 204 runs a weekday instead of 108; the report expects it.
- Korea's daytime (10:00–18:00 KST in winter) is the US overnight session (20:00–04:00 ET, 주간거래), not pre-market.
  Yahoo doesn't have it: 1-minute chart bars with pre/post over 4 days (NVDA, TSLA, QQQ) stop at 19:59 and start at
  04:00 ET, and the quote has no overnight field. Then the after-hours price stays, with its time.
- Overnight prices, if wanted: KIS 주간거래 quotes (exchange codes BAQ / BAY / BAA, untested; one call a ticker, so
  the fixed ETFs and recent mentions only), or Nasdaq / S&P futures (NQ=F, ES=F on Yahoo, nearly 24 h).

## 2026-12-10 — Telegram polls in one database request (log ingestion)
- Log ingestion was at 0.92 of the free plan's 1 GB on 12-10 (~0.1 GB a day). 96% is the API gateway log: one
  ~2.6 KB entry per supabase-js request, whatever its size (40k a day). Deleting logs doesn't help: ingestion is counted
  when written. Billing and enforcement start after the grace period, early 2027.
- telegram-ingest made ~18k of those a day: per channel per run, a `last_msg_id` read, 1–3 post upserts (posts already
  stored are refreshed every poll) and a state update. Now `syncChannel` saves every page's posts and the channel's state
  in one `telegram_save_poll` call (migration 20261210000000), and telegram-ingest passes `last_msg_id` from its channel
  list. Expected ~5k a day instead (−13k, about a third of all log volume).
- Same writes as before; one difference: a multi-page poll that fails part way saves nothing (before: the pages before
  the failure). last_msg_id doesn't move either way, so the next poll fetches them again.
- youtube-ingest likewise (~7k a day; migration 20261210000001): a channel poll is one `youtube_save_poll` call (it
  picks the videos to store in SQL: the newest 5 on a first poll, else those at least as new as the oldest stored;
  `entriesToStore` is gone), a batch of transcripts one `youtube_save_transcripts` call per language, and the closing
  count of videos left runs only when the batch was full. ~2k a day expected (a run: 1 + channels + 1).
- market-ingest-us's mentioned tickers (~970, not the ~3,000 assumed): `us_mentioned_tickers` (20261210000002), one
  request a run instead of ~8 (paged post reads, then us_symbols 200 at a time), −1.4k a day. It and `gate_lists`
  return one JSON value, since the API cuts row answers at 1,000.
- Most `us_symbols` traffic was the gates (Telegram, X) loading their name lists: 2,770 stocks and 7,409 symbols in
  pages, 12 requests a load, ~170 loads a day (the 6-hour cache rarely outlives a worker). `gate_lists`
  (20261210000003): one request, the same 0.7 MB. −1.9k a day.
- Next if needed: `ingest_runs` (3 per run, ~4.9k a day), x-ingest's per-author updates (~0.9k), polling less often.
  Log query (61 of 100 GB) comes from reading logs: `cold-report` with long windows, the dashboard.

## 2026-12-10 — Cold calls: the region hop costs more than cold starts
- `cold-report --hours 24` (12-09 15:06 → 12-10 15:06 KST; the free plan keeps ~1 day of logs, so 96 h isn't
  possible). 449 tool calls, all found in the gateway log; nearly all land in us-east-1 and are forwarded to Mumbai.
  Raw output: `bench-results/20261210T060606Z-cold-report-24h.txt` (gitignored).
- p50: handler ~290 ms; landing − Mumbai (the hop, every call) ~480 ms (p95 ~930); a cold Mumbai worker +~520 ms
  (11% of calls); a cold landing worker +~400 ms (12%). Averaged per call: hop ~480, cold Mumbai ~60, cold landing ~50.
- The ~430 ms of a cold Mumbai call outside the boot (110 ms) is before the handler: code load and the first token
  check. The handler itself is only a little slower cold (355 vs 292), so the DB connection isn't the main cost.
- `server/discover` / `subscriptions/listen`: 231 forwarded a day, 111 of them booted a Mumbai worker (~2/3 of
  Mumbai boots). Not changed: they may be what warms Mumbai for the tool call after them.
- **Decided:** the fix for cold-call latency is moving the database to us-east-1 (~480 ms off every call, one worker
  per call instead of two); the keys-in-worker / parallel-connection fix (≤ ~60 ms a call) isn't worth it alone. Not
  doing the move until latency becomes a problem: it is a new project and a data migration.
- Forwarding still pays: tool calls make 1.7 sequential DB rounds on average (3 days: `get_telegram_feed` 2.0,
  `get_x_feed` 3.0, most others 1), and a round trip from us-east-1 took ~650–800 ms (11-16) vs the ~480 ms hop.
  Today's request collapsing was ingest-side only; the tools' queries are unchanged.

## 2026-12-12 — A dead Telegram channel came back through `set_my_channels`
- `thekobeissiletter` (set inactive 11-26) was active again from 12-11 06:09 UTC, after a user's `set_my_channels`
  named it, and failed every telegram-ingest run since (75 failures in 30 days, most of the job's).
- Cause: `ensureChannel` set an inactive channel `active = true` before fetching it; the fetch then failed, the call
  returned an error, and nothing turned it off again. Now it fetches the preview first, as for a new channel, and
  reactivates only if there is one. Set it inactive again in production.
- Same fix for X (`ensureAccount`: one Apify call, as for a new account; reactivated only if it has posts) and
  YouTube (`ensureChannel`: its feed). A failed check leaves the account/channel inactive and its posts kept.

## 2026-12-15 — Telegram posts are written once, then only on edits (save timeouts)
- telegram-ingest failed 3 times since 12-13 with "save posts: canceling statement due to statement timeout" (8 s), on
  a poll saving ~20 posts. Postgres log: the statement was cancelled while the trigram index on `text`
  (`telegram_messages_text_trgm_idx`, 20 MB) flushed its 4 MB GIN pending list; the next writer waited 6.4 s for it.
- Why the list filled: every poll upserted every post on its pages to refresh `views`: 1.88M updates on ~7,200 rows,
  ~470k of them not in place, each writing all 7 indexes. Tested locally (PG 17.11, as production): a post over ~2 KB
  (1,064 stored) is never updated in place, whatever the page's free space: its stored text is compressed or out of
  line and the new value isn't, so `text` compares as changed. Short posts move only when their page is full.
- Now (migration 20261215000000, `telegram_save_posts`): only new posts and posts the page marks edited reach the
  upsert, and a stored one is written only when its text changed (a second edit is caught; empty text keeps the stored
  one). 13% of posts carry the edited mark. Live check of all 22 channels' newest pages (423 posts): no text change
  without it. A 20-post poll: 127 KB of WAL → 286 B, no row written. The backfill path uses the same function.
- Views and X's views / likes / reposts / replies are no longer kept (nothing sorted or filtered by them): stage 1 stops
  writing and returning them. No tool input or outputSchema uses them, so cached tool lists keep working; only
  get_x_feed's description promised "view and like counts" (missed by the first search, fixed after deploy; clients
  that cached it see the old text until they refresh, harmless: the fields are just absent). WAL baseline for the
  effect: 61 GB since 10-02 (~0.9 GB a day), `pg_stat_wal`.

## 2026-12-20 — Muse (Meta's agent) connects with a manual OAuth client
- Muse asks for a client ID: unlike Claude and ChatGPT, it doesn't register itself (dynamic client registration).
- **Decided:** a manual OAuth app in Supabase → Authentication → OAuth Server: public (no secret, PKCE), grants
  authorization_code + refresh_token, redirect `https://agent.meta.ai/api/hatch/oauth/callback`. The user enters its
  client ID (`auth.oauth_clients.id`) with the MCP URL. Works (12-21).
- Any other client that asks for a client ID: the same, with its own redirect URI; if it requires a secret, make the app
  confidential. Login still needs the Google test user and `ALLOWED_USERS`.

## 2026-12-22 — youtube-ingest moved to Seoul (feed 503s from Mumbai)
- Every youtube-ingest run ran in ap-south-1 (no `x-region`). Its RSS feeds answer 503 every day ~12:00–17:00 KST, all
  channels at once; failed runs 8/day (12-16..18) → 23 on 12-22, with the window widening from ~15:00. Channels fall to
  hourly retries; nothing lost (a feed lists the last 15 uploads), new videos up to ~1 h late, hourly alerts.
- A Seoul vs Mumbai test at 17:01 KST was inconclusive (the window had just closed; both ok).
- **Decided:** cron sends `x-region: ap-northeast-2`, like the other ingest jobs. (It didn't stop the 503s: 12-27.)
- Not a fault: the 17 pending transcripts are mostly `UCupvZG-5ko_eiXAupbDfxWw` (~30% of its videos never get one);
  `none` has been ~25% of videos a week since 11-30.

## 2026-12-22 — market-ingest-us: cleanup compares tickers in code (URL too long)
- Every run from 06:18 KST failed at `us_quotes cleanup`: its `not.in.(every tracked ticker)` filter put ~15.3 KB in
  the URL; 1,204 tickers worked, 1,207 got "http2 error: stream error". Quotes stayed fresh (upserts run before it);
  stale tickers weren't removed, and every run alerted.
- Now: read the stored tickers (pages of 1,000), compare in code (`untracked`), delete only the ones that go
  (`in`, 200 at a time). Same safety check (`cleanupLooksRight`).

## 2026-12-27 — YouTube: hourly /videos page sweep for channels the feed can't fetch
- Seoul didn't help (12-23..26: 12–16 failed runs a day, all feed 503s, 12:00–17:00 KST). In that window ~30% of feed
  polls fail all 3 tries (12-24: 125 of 374), and from a home connection too (12-27: 43–82% of single requests), so it's
  YouTube's feed, not cloud IPs. Retries barely help (24 polls: 3 tries 50% failed, 6 tries 33%): a feed stays down for
  minutes, per channel. The channel's `/videos` page answered every time: 110/110 from home, 99/99 from Supabase
  (Seoul and Mumbai, temporary probe function), while the feed answered 60%.
- **Decided:** feed every 5 min with no backoff and no alert; a channel with no successful fetch (feed or page) for an
  hour is swept by the hourly `youtube-pages` job: its `/videos` page (newest 30 ids), then the watch page of each video
  above the newest stored (≤ 5) for its exact time, original title and description. All or nothing per channel; a page
  without videos fails (layout changed, or refused). A failed sweep alerts; the 18:00 report counts pages (~55 a day
  at most for 11 channels over a 5-hour window). Migration 20261227000000 (`last_ok_at`, `youtube_save_poll(p_feed)`).
- Not taken: the Data API (needs a Google key; the fallback if YouTube starts refusing the pages), Apify (paid, a
  third-party scraper), the page on every poll (~1 GB a day, more likely noticed).
- No `Accept-Language` header: with `en`, titles come back machine-translated. Live streams and Shorts aren't on
  `/videos`: they wait for the feed.

## 2026-12-28 — YouTube: no watch pages, adding a channel without the feed, `ko` by default
- Watch pages answer 429 from Supabase (temporary probe function in Seoul, Mumbai, us-east-1; the first calls were a
  burst, but spaced ones minutes later got it too), while `/videos` answers. No sweep had needed one yet (21 runs, 0
  swept).
- **Decided:** the sweep reads only `/videos`: title and "2 hours ago" (Korean or English), so a swept video's time is
  approximate and it has no description. Good enough for sorting, `days` and the 48 h transcript limit. A page with no
  readable time at all fails. Not checked any more: a collab video that belongs to another channel.
- `add_youtube_channel` needed the feed twice, so it failed often ~12:00–17:00 KST. Now it checks the channel's `/videos`
  page and saves it (`last_ok_at` = now, so the sweep waits an hour); the next feed poll stores the videos.
- The language is no longer guessed from titles: `ko` unless the AI passes `language` (the descriptions tell it to).
  Apify takes one language a call; without one it prefers English, also for dubbed Korean videos.
- At most 50 channels (was 20).
- `_shared/youtube.ts` split: only `embeddedJson` was shared. Collection is in `youtube-ingest/` (`feed.ts`, `pages.ts`,
  `transcripts.ts`), finding a channel and reading transcripts in `mcp/youtube.ts`.

## 2026-12-28 — X: Xquik's API directly instead of its Apify actor
- No posts from 12-24 02:11 KST: the actor `xquik/x-tweet-scraper` went paid-plan only on 12-23 and answers the free plan
  with an empty list, so every run looked ok. Only the 18:00 report's quiet line could show it.
- **Decided:** Xquik's own search API (`XQ_API_KEY`), $10 prepaid, $0.00015 per post, empty searches free. Compared for
  12-20..12-23: the same 117 posts as stored, all fields equal. Not taken: Apify Starter ($19 a month), X's API (~$7 a
  month, the fallback), other actors (rate limited, crashed, or only an account's latest ~5 posts).
- No 10-minute overlap: a poll asks from the second after the newest post returned (not from the poll's time, so a post
  the search shows late is still found). Edits after the first fetch are no longer picked up.
- The cap is 300 posts a poll for all accounts together (was 100 each).
- A day without a post from any account alerts, once a day (longest quiet stretch before: 16 h).
- `quoted_url` held the link's JSON object instead of the URL, for all 89 quotes stored so far; fixed for new posts.

## 2026-12-29 — Engagement count columns dropped (stage 2 of 12-15)
- Migration 20261229000000: `telegram_feed` without `views`; dropped `telegram_messages.views` / `edited` and
  `x_posts.views` / `likes` / `reposts` / `replies`. No function to deploy: the code stopped using them in stage 1.
- Safe now: 14 days of tool calls without an error about them; the ingests run clean.
- For tidiness, not space: the values are ~65 KB in all, of a 393 MB database.

## 2026-12-30 — X: Xquik being down alerts only after 12 failed polls in a row
- 12-29 20:24 to 12-30 07:49 KST: 90 of 144 runs failed, all HTTP 503 "busy"; 12 alerts, nothing to do. No posts lost
  (23 stored, the same 23 when searched again), the latest 58 min late.
- **Decided:** a 5xx or no answer alerts from the 12th failed poll in a row (~1 h; that night: 2 streaks). Out of credits,
  a bad key, a failed backfill or gate still alert at once.
- One search for all 5 accounts stays: 9 rounds from a home connection, avg 4.6 s vs 4.8 s for one search per account
  in turn (~1 s each), same posts. If Xquik keeps failing: X's API (~$7 a month).

## Open
- YouTube channels are polled one after another, none started after 25 s (11 took ~16 s on 12-28, two feeds failing):
  near 50 channels a run won't reach them all.
- youtube-pages (12-27): after a few days, check the report's page counts and the sweeps' failures. If YouTube starts
  refusing the pages from cloud IPs: the Data API (`playlistItems.list` on the `UU…` uploads playlist, 1 unit a call).
- Cold calls: move the database to us-east-1 when latency becomes a problem (decided 12-10; new project + data
  migration; the Seoul ingest jobs would then write across the Pacific). Set aside: keep-warm ping, keys-in-worker
  (≤ ~60 ms a call), answering `server/discover` on the landing copy (may make tool calls colder; test first).
- `screen_stocks`' cold SQL (1.3–1.9 s vs ~0.25 s warm): `explain (analyze, buffers)` after idle. Re-measure PERF-1 /
  PERF-6 with warm and after-idle calls apart.
- Load benchmark (`bench:load`, not built): 1 → 50 concurrent calls, read-only tools, short runs.
