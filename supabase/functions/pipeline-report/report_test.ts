// Unit tests for the daily pipeline report's text (report.ts).
// Run from the repo root: deno task test

import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1.0.19'
import {
  buildReport, errorKind, expectedRuns, gateReport, KIS_SNAPSHOTS, marketReport, reportWindowEnd, type Run, scheduleReport, xReport, youtubePagesReport, youtubeReport,
} from './report.ts'

const END = new Date('2026-11-17T09:00:00Z') // Tue 18:00 KST
const at = (kst: string) => new Date(`2026-11-17T${kst}:00+09:00`).toISOString()

const kis = (time: string, rows = 2771): Run => ({
  job: 'kis-ingest', started_at: at(time), ok: true, error: null,
  summary: { date: '20261117', rows, as_of: at(time) },
})
const krx: Run = {
  job: 'krx-ingest', started_at: at('07:00'), ok: true, error: null,
  summary: { targets: ['20261116', '20261117'], results: { '20261116': 2789, '20261117': 0 } },
}
const tg = (newPosts: number): Run => ({ job: 'telegram-ingest', started_at: at('10:00'), ok: true, error: null, summary: { new_posts: newPosts } })
const mk = (set: string, iso: string, ok = true, summary: object = {}): Run =>
  ({ job: `market-ingest-${set}`, started_at: new Date(iso).toISOString(), ok, error: ok ? null : 'x', summary })
// The window (Mon 18:00 → Tue 18:00 KST): live through the day, bonds Mon 18:30, US Mon night → Tue morning
const markets = [
  mk('live', '2026-11-17T09:01:00+09:00'), mk('live', '2026-11-17T17:56:00+09:00'),
  mk('bonds', '2026-11-16T18:30:00+09:00'),
  mk('us', '2026-11-17T05:03:00+09:00', true, { stored: 650 }), mk('us', '2026-11-17T06:58:00+09:00', true, { stored: 651 }),
  mk('global', '2026-11-17T17:50:00+09:00'),
]
const yt = (newVideos: number, t: object = {}, ok = true): Run => ({
  job: 'youtube-ingest', started_at: at('10:02'), ok, error: ok ? null : 'x',
  summary: { new_videos: newVideos, transcripts: { fetched: 0, waiting: 0, none: 0, failed: 0, left: 0, ...t } },
})
// `count` ok runs of `job`, `stepMin` apart from `fromIso`, each with `summary(i)`
const every = (job: string, fromIso: string, stepMin: number, count: number, summary: (i: number) => object = () => ({})): Run[] =>
  Array.from({ length: count }, (_, i) => ({
    job, ok: true, error: null, summary: summary(i),
    started_at: new Date(Date.parse(fromIso) + i * stepMin * 60_000).toISOString(),
  }))
// A whole day on schedule (Mon 18:00 → Tue 18:00 KST), as expectedRuns(2) has it; the samples above come first so
// that the lines' sums and "last" times stay readable
const kisDay = [...every('kis-ingest', at('09:05'), 5, 76, () => ({ date: '20261117', rows: 2771 })), kis('15:40'), kis('17:05')]
  .map((r) => ({ ...r, summary: { ...r.summary, as_of: r.started_at } }))
const fullDay: Run[] = [
  ...every('krx-ingest', '2026-11-16T23:00:00Z', 30, 6, () => krx.summary),
  ...kisDay,
  ...every('telegram-ingest', '2026-11-16T09:00:00Z', 5, 288, (i) => ({ new_posts: i === 0 ? 3 : i === 1 ? 2 : 0 })),
  ...every('x-ingest', '2026-11-16T09:04:00Z', 5, 288, (i) => ({ accounts: 5, new_posts: i === 0 ? 4 : 0 })),
  ...every('youtube-ingest', '2026-11-16T09:02:00Z', 5, 288, (i) => yt(i < 1 ? 2 : 0, { fetched: i < 2 ? 1 : 0 }).summary),
  ...every('youtube-pages', '2026-11-16T09:00:00Z', 60, 24, () => ({ unresolved: 0, swept: 0, resolved: 0, pages: 0, new_videos: 0 })),
  ...every('market-ingest-live', '2026-11-16T09:01:00Z', 5, 96), ...every('market-ingest-live', '2026-11-17T00:01:00Z', 5, 108),
  ...every('market-ingest-bonds', '2026-11-16T09:30:00Z', 60, 1),
  ...every('market-ingest-us', '2026-11-16T09:03:00Z', 5, 192, () => ({ stored: 651 })),
  ...every('market-ingest-us', '2026-11-17T08:03:00Z', 5, 12, () => ({ stored: 651 })),
  ...every('market-ingest-global', '2026-11-16T09:07:00Z', 10, 144),
  ...every('pipeline-report', '2026-11-16T09:00:01Z', 60, 1, () => ({ sent: true })),
]
const newest = {
  telegram: '2026-11-17T08:40:00Z', x: '2026-11-17T06:10:00Z', youtube: '2026-11-17T01:00:00Z', usQuote: '2026-11-16T21:00:00Z',
}
const healthy = {
  end: END,
  runs: fullDay,
  pendingKrxDays: [],
  krxLatest: { bas_dd: '2026-11-16', row_count: 2789 },
  channelErrors: [],
  newest,
}

Deno.test('report window: the latest 18:00 KST at or before now', () => {
  assertEquals(reportWindowEnd(new Date('2026-11-17T09:00:30Z')), END) // sent at 18:00:30
  assertEquals(reportWindowEnd(new Date('2026-11-17T08:59:00Z')), new Date('2026-11-16T09:00:00Z')) // 17:59: yesterday's
})

Deno.test('a healthy trading day', () => {
  assertEquals(buildReport(healthy), [
    '📊 Data pipeline · 11-17 (Tue)',
    `✅ KIS: ${KIS_SNAPSHOTS} snapshots today, last 17:05 (2,771 stocks)`,
    '✅ KRX official: latest 11-16 (2,789 stocks), loaded 11-16',
    '✅ Telegram: 288 polls, 5 new posts, newest 11-17 17:40',
    '✅ X: 288 polls, 4 new posts from 5 accounts, newest 11-17 15:10',
    '✅ YouTube: 288 polls, 2 new videos, 2 transcripts fetched',
    '✅ YouTube pages: 0 pages for 0 channel sweeps, 0 new videos',
    '✅ Markets: KR 204 runs, last 17:56; KR bonds 18:30; US 204 runs, last 17:58, 651 stocks; gold/silver/BTC 144 runs, last 17:57',
    '✅ Schedule: 1,448 of 1,448 scheduled runs ok',
    '✅ No failed runs since yesterday 18:00',
  ].join('\n'))
})

Deno.test('schedule: a job that stopped, or fails most runs, is flagged; the expected counts follow the weekday', () => {
  // telegram-ingest stopped at 16:00 KST (24 runs missing at the end), x-ingest ran only 100 times
  const runs = healthy.runs.filter((r) => !(r.job === 'telegram-ingest' && r.started_at >= '2026-11-17T07:00:00.000Z'))
    .filter((r) => r.job !== 'x-ingest').concat(every('x-ingest', '2026-11-17T00:40:00Z', 5, 100, () => ({ accounts: 5 })))
  assertEquals(scheduleReport(runs, END, 2), '❌ Schedule: telegram-ingest last ok 11-17 15:55; x-ingest 100 of 288 ok')
  // a 401 (a wrong secret) is a failed run: counted against the schedule like any other
  const refused = healthy.runs.map((r) => (r.job === 'youtube-ingest' && r.started_at >= '2026-11-17T02:00:00.000Z' ? { ...r, ok: false } : r))
  assertStringIncludes(scheduleReport(refused, END, 2), 'youtube-ingest 204 of 288 ok, last ok 11-17 10:57')
  // weekends: no KR/US sets on Sunday, Friday night's runs on Saturday, no bonds/US on Monday
  assertEquals([0, 1, 6].map((d) => expectedRuns(d)['market-ingest-live']), [0, 108, 96])
  assertEquals([0, 1, 2, 6].map((d) => expectedRuns(d)['market-ingest-us']), [0, 12, 204, 192])
})

Deno.test('X: polls, posts, accounts; a day without a new post is flagged; a job that never ran or never succeeded', () => {
  const xs = every('x-ingest', '2026-11-16T09:04:00Z', 5, 3, () => ({ accounts: 5, new_posts: 0 }))
  assertEquals(xReport(xs, END, '2026-11-17T06:10:00Z'), '✅ X: 3 polls, 0 new posts from 5 accounts, newest 11-17 15:10')
  assertEquals(
    xReport(xs, END, '2026-11-15T06:10:00Z'),
    '⚠️ X: 3 polls, 0 new posts from 5 accounts, newest 11-15 15:10 (none in 24 h: is the actor returning posts?)',
  )
  const capped = [...xs, { ...xs[0], summary: { accounts: 5, new_posts: 100, capped: ['bespokeinvest'] } }]
  assertEquals(
    xReport(capped, END, '2026-11-17T06:10:00Z'),
    '⚠️ X: 4 polls, 100 new posts from 5 accounts, newest 11-17 15:10 (bespokeinvest hit the per-run cap: older posts in the gap may be missing)',
  )
  assertEquals(xReport([], END), "❌ X: x-ingest didn't run")
  assertEquals(xReport(xs.map((r) => ({ ...r, ok: false })), END), '❌ X: no successful run (3 failed runs)')
})

Deno.test('freshness: Telegram, YouTube and US prices that stopped arriving are flagged while runs are ok', () => {
  const text = buildReport({
    ...healthy,
    newest: { ...newest, telegram: '2026-11-17T01:00:00Z', youtube: '2026-11-13T01:00:00Z', usQuote: '2026-11-15T21:00:00Z' },
  })
  assertStringIncludes(text, '⚠️ Telegram: 288 polls, 5 new posts, newest 11-17 10:00 (none in 6 h)')
  assertStringIncludes(text, '⚠️ YouTube: 288 polls, 2 new videos, 2 transcripts fetched; no new video since 11-13 10:00')
  assertStringIncludes(text, '⚠️ Markets: US prices are from 11-16 06:00 (a US holiday, or stale) (KR 204 runs')
})

Deno.test('KIS: fewer snapshots than scheduled, or a short stock list, is flagged', () => {
  const few = healthy.runs.filter((r) => !(r.job === 'kis-ingest' && r.started_at < at('12:00')))
  assertStringIncludes(buildReport({ ...healthy, runs: few }), `⚠️ KIS: 43 snapshots today (of ${KIS_SNAPSHOTS} scheduled), last 17:05 (2,771 stocks)`)
  // every snapshot stored, but of a stock list a third short (a KRX day written in part)
  const short = healthy.runs.map((r) => (r.job === 'kis-ingest' ? { ...r, summary: { ...r.summary, rows: 1000 } } : r))
  assertStringIncludes(buildReport({ ...healthy, runs: short }), `⚠️ KIS: ${KIS_SNAPSHOTS} snapshots today, last 17:05 (1,000 stocks; KRX's latest day has 2,789)`)
})

Deno.test('failures, a missing KRX day and a failing channel are flagged', () => {
  const text = buildReport({
    ...healthy,
    runs: [
      ...healthy.runs,
      { job: 'kis-ingest', started_at: at('10:00'), ok: false, error: 'refused snapshot: x', summary: { date: '20261117' } },
      { job: 'kis-ingest', started_at: at('10:05'), ok: false, error: 'refused snapshot: y', summary: { date: '20261117' } },
    ],
    pendingKrxDays: ['2026-11-16'],
    channelErrors: [{ username: 'somechan', last_error: 'no public preview' }],
  })
  assertStringIncludes(text, '❌ KRX official: 11-16 not loaded (only KIS data)')
  assertStringIncludes(text, '⚠️ Telegram channels failing: somechan (no public preview)')
  assertStringIncludes(text, '❌ kis-ingest: 2 failed runs (2 kinds): 1× last 11-17 10:00: refused snapshot: x | 1× last 11-17 10:05: refused snapshot: y')
  assert(!text.includes('No failed runs'))
})

Deno.test('a trading day without a snapshot after the close, or without any', () => {
  assertStringIncludes(buildReport({ ...healthy, runs: [krx, kis('09:05'), tg(1)] }), `⚠️ KIS: 1 snapshot today (of ${KIS_SNAPSHOTS} scheduled), last 09:05`)
  assertStringIncludes(buildReport({ ...healthy, runs: [krx, tg(1)] }), "❌ KIS: kis-ingest didn't run today")
})

Deno.test('weekend and weekday holiday: short "market closed" report, no KIS line', () => {
  const sat = buildReport({ ...healthy, end: new Date('2026-11-21T09:00:00Z'), runs: [krx, tg(4)] })
  assertStringIncludes(sat, '· market closed')
  assert(!sat.includes('KIS'))
  const holiday: Run = {
    job: 'kis-ingest', started_at: at('09:05'), ok: true, error: null,
    summary: { date: '20261117', skipped: 'not a trading day (latest is 20261116)' },
  }
  const text = buildReport({ ...healthy, runs: [krx, holiday, tg(1)] })
  assertStringIncludes(text, '11-17 (Tue) · market closed')
  assert(!text.includes('KIS:'))
})

Deno.test('jobs that never ran are flagged', () => {
  const text = buildReport({ ...healthy, runs: [kis('15:40')] })
  assertStringIncludes(text, "❌ KRX: krx-ingest didn't run (08:00–10:30)")
  assertStringIncludes(text, "❌ Telegram: telegram-ingest didn't run")
  assertStringIncludes(text, "❌ YouTube: youtube-ingest didn't run")
  assertStringIncludes(text, "❌ Markets: market-ingest-live didn't run; market-ingest-bonds didn't run; market-ingest-us didn't run; market-ingest-global didn't run")
})

Deno.test('YouTube: videos waiting now, given up or failed, a job that never ran or never succeeded', () => {
  const runs = [yt(1, { fetched: 1, waiting: 3 }), yt(0, { none: 1 })]
  assertEquals(
    youtubeReport(runs, { count: 1, oldest: '2026-11-16T12:14:30Z' }),
    '⚠️ YouTube: 2 polls, 1 new video, 1 transcript fetched, 1 waiting for captions (oldest uploaded 11-16 21:14); 1 without a transcript after 48 h',
  )
  assertEquals(youtubeReport([yt(0, { failed: 2 })]), '⚠️ YouTube: 1 poll, 0 new videos, 0 transcripts fetched; 2 failed')
  assertEquals(youtubeReport([], { count: 0, oldest: null }), "❌ YouTube: youtube-ingest didn't run")
  assertEquals(youtubeReport([yt(0, {}, false), yt(0, {}, false)]), '❌ YouTube: no successful run (2 failed runs)')
})

Deno.test('YouTube pages: pages, sweeps and videos from every sweep, failed ones flagged; the feed polls that failed', () => {
  const page = (pages: number, swept: number, videos: number, ok = true): Run => ({
    job: 'youtube-pages', started_at: at('14:00'), ok, error: ok ? null : 'x', summary: { swept, resolved: ok ? swept : swept - 1, pages, new_videos: videos },
  })
  const feed = (polled: number, failed: number): Run => ({ job: 'youtube-ingest', started_at: at('14:02'), ok: true, error: null, summary: { polled, feed_failed: failed, new_videos: 0 } })
  const runs = [page(0, 0, 0), page(12, 9, 2), page(14, 10, 1), feed(11, 4), feed(11, 0)]
  assertEquals(youtubePagesReport(runs), '✅ YouTube pages: 26 pages for 19 channel sweeps, 3 new videos (feed: 4 of 22 polls failed)')
  assertEquals(
    youtubePagesReport([page(3, 2, 0, false), page(1, 1, 1)]),
    '⚠️ YouTube pages: 4 pages for 3 channel sweeps, 1 new video; 1 failed sweep',
  )
  assertEquals(youtubePagesReport([feed(11, 1)]), "❌ YouTube pages: youtube-pages didn't run (feed: 1 of 11 polls failed)")
})

Deno.test('markets: a set with only failed runs is flagged, the others listed as ok', () => {
  const runs = [...markets.filter((r) => r.job !== 'market-ingest-us'), mk('us', '2026-11-17T05:03:00+09:00', false), mk('us', '2026-11-17T05:08:00+09:00', false)]
  assertEquals(
    marketReport(runs, 2),
    '❌ Markets: market-ingest-us: no successful run (2 failed runs) (ok: KR 2 runs, last 17:56; KR bonds 18:30; gold/silver/BTC 17:50)',
  )
})

Deno.test('markets: what each day expects (Sun global only, Mon live + global, Sat all: Friday night is in the window)', () => {
  const g = mk('global', '2026-11-16T17:50:00+09:00')
  assertEquals(marketReport([g], 0), '✅ Markets: gold/silver/BTC 17:50') // Sunday: only the 24/7 set
  assertEquals(marketReport([], 0), "❌ Markets: market-ingest-global didn't run")
  assertEquals(marketReport([g], 1), "❌ Markets: market-ingest-live didn't run (ok: gold/silver/BTC 17:50)") // Monday: no bonds / US on Sunday
  assertEquals(marketReport([g], 6), "❌ Markets: market-ingest-live didn't run; market-ingest-bonds didn't run; market-ingest-us didn't run (ok: gold/silver/BTC 17:50)")
  assertEquals(marketReport([mk('live', '2026-11-16T09:01:00+09:00'), g], 1), '✅ Markets: KR 09:01; gold/silver/BTC 17:50')
})

Deno.test('Telegram gate: posts, noise share, tokens and cost over the day; off when no run gated', () => {
  const run = (gate: unknown, extra: object = {}): Run => ({ ...tg(1), summary: { new_posts: 1, gate, ...extra } })
  const g = (gated: number, noise: number, left: number, failed = 0) => ({ gated, noise, failed, left, tokens: { input: gated * 1500, output: gated * 100 } })
  assertEquals(gateReport([tg(1), tg(2)]), null)
  // 120 posts, 18 noise; 180K in at $0.10/M + 12K out at $0.50/M = $0.024
  assertEquals(gateReport([run(g(40, 6, 400)), run(g(40, 5, 360)), run(g(40, 7, 320))]),
    '✅ Telegram gate: 120 posts gated, 15% noise (18), 320 still ungated · 180K in / 12K out tokens ≈ $0.02') // the backlog after the last run
  assertStringIncludes(gateReport([run(g(38, 3, 0, 2))])!, '⚠️ Telegram gate: 38 posts gated')
  assertStringIncludes(gateReport([run(g(38, 3, 0, 2))])!, '2 failed calls')
  assertStringIncludes(gateReport([run(g(10, 1, 0)), run({ error: 'gate: every call failed: 401' })])!, '❌ Telegram gate: 10 posts gated, 10% noise (1), 1 run with every call failing')
  // in the report, under the polls; a gate-only run (?gate=N) isn't a poll
  const text = buildReport({ ...healthy, runs: [krx, kis('09:05'), kis('15:40'), kis('16:00'), run(g(2, 0, 0)), run(g(300, 30, 0), { gate_only: true })] })
  assertStringIncludes(text, '✅ Telegram: 1 poll, 1 new post, newest 11-17 17:40\n✅ Telegram gate: 302 posts gated, 10% noise (30)')
})

Deno.test('failed runs: the same failure on different channels or runs is one kind of error', () => {
  const kinds = [
    'UCOB62fKRT7b73X7tRxMuN2g: feed UCOB62fKRT7b73X7tRxMuN2g: HTTP 503',
    'UCw8pcmyPWGSik7bjJpeINlA: feed UCw8pcmyPWGSik7bjJpeINlA: HTTP 503; UC_JJ_NhRqPKcIOj5Ko3W_3w: feed UC_JJ_NhRqPKcIOj5Ko3W_3w: HTTP 503',
  ].map(errorKind)
  assertEquals(new Set(kinds).size, 1)
  const tg = [
    't.me unreachable: 2 channels in a row gave no answer (last: t.me/s/watcherguru: no answer in 10 s (2 attempts)); stockbot: …',
    't.me unreachable: 2 channels in a row gave no answer (last: t.me/s/durov: no answer in 10 s (2 attempts)); ehdwl: …',
  ].map(errorKind)
  assertEquals(new Set(tg).size, 1)
  assert(errorKind('refused snapshot: x') !== errorKind('apify: HTTP 502: Bad Gateway'))
})
