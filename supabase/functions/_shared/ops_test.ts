// Unit tests for the ingest run record and alerts (ops.ts): what is stored and said about a run.
// Run from the repo root: deno task test

import { assertEquals, assertRejects } from 'jsr:@std/assert@1.0.19'
import { allRows, deadline, errorOf, FAILING_AFTER, FAILING_RETRY_MS, isDue, isFailing, kstTime, PAGE_ROWS, summaryOf } from './ops.ts'

Deno.test('errorOf: each ingest function reports failures its own way', () => {
  // kis-ingest
  assertEquals(errorOf({ date: '20261117', error: 'refused snapshot: 40% of stocks missing' }), 'refused snapshot: 40% of stocks missing')
  // krx-ingest: one day failed, one loaded
  assertEquals(
    errorOf({ targets: ['20261116', '20261117'], results: { '20261116': 2789, '20261117': 'error: KRX stk_bydd_trd 20261117: HTTP 401' } }),
    '20261117: KRX stk_bydd_trd 20261117: HTTP 401',
  )
  // telegram-ingest: one channel failed
  assertEquals(
    errorOf({ polled: 2, results: [{ channel: 'a', ok: true, new_posts: 1 }, { channel: 'b', ok: false, error: 'no posts parsed' }] }),
    'b: no posts parsed',
  )
  // youtube-ingest: a channel failed and the transcript call failed as a whole
  assertEquals(
    errorOf({ polled: 2, results: [{ channel: 'UCa', ok: false, error: 'feed UCa: HTTP 404' }], transcripts: { error: 'transcripts: apify: HTTP 401: x' } }),
    'UCa: feed UCa: HTTP 404; transcripts: apify: HTTP 401: x',
  )
  // nothing recognizable: the caller falls back to the HTTP status
  assertEquals(errorOf({ results: { '20261117': 2789 } }), null)
  assertEquals(errorOf(null), null)
  assertEquals(errorOf('not json'), null)
})

Deno.test('summaryOf keeps only failed Telegram channels; other answers as they are', () => {
  const tg = { polled: 2, new_posts: 3, results: [{ channel: 'a', ok: true }, { channel: 'b', ok: false, error: 'x' }] }
  assertEquals(summaryOf(tg), { polled: 2, new_posts: 3, results: [{ channel: 'b', ok: false, error: 'x' }] })
  const kis = { date: '20261117', rows: 2771, as_of: '2026-11-17T06:40:00Z' }
  assertEquals(summaryOf(kis), kis)
  assertEquals(summaryOf(null), null)
})

Deno.test('kstTime', () => {
  assertEquals(kstTime(new Date('2026-11-17T06:40:00Z')), '11-17 15:40')
  assertEquals(kstTime(new Date('2026-11-17T15:30:00Z')), '11-18 00:30') // after midnight KST
})

Deno.test('errorOf: a Telegram poll that stopped early is named first', () => {
  assertEquals(
    errorOf({
      results: [{ channel: 'a', ok: false, error: 'no answer in 10 s' }, { channel: 'b', ok: false, error: 'no answer in 10 s' }],
      poll_stopped: 't.me unreachable: 2 channels in a row gave no answer',
      not_polled: ['c'],
    }),
    't.me unreachable: 2 channels in a row gave no answer; a: no answer in 10 s; b: no answer in 10 s',
  )
})

// A table of n rows served like PostgREST: at most PAGE_ROWS per request, whatever range is asked for
const table = (n: number) => {
  const asked: [number, number][] = []
  const page = (from: number, to: number) => {
    asked.push([from, to])
    const rows = Array.from({ length: Math.max(0, Math.min(n, to + 1) - from) }, (_, i) => from + i).slice(0, PAGE_ROWS)
    return Promise.resolve({ data: rows, error: null })
  }
  return { page, asked }
}

Deno.test('allRows: pages past 1,000 rows until a short page', async () => {
  const t = table(2406)
  const rows = await allRows(t.page)
  assertEquals([rows.length, rows[0], rows[2405]], [2406, 0, 2405])
  assertEquals(t.asked, [[0, 999], [1000, 1999], [2000, 2999]])
})

Deno.test('allRows: an exact multiple of the page size takes one more, empty request; none is one request', async () => {
  const t = table(2000)
  assertEquals((await allRows(t.page)).length, 2000)
  assertEquals(t.asked.length, 3)
  const e = table(0)
  assertEquals([(await allRows(e.page)).length, e.asked.length], [0, 1])
})

Deno.test('allRows: an error on any page throws', async () => {
  let n = 0
  const page = () => Promise.resolve(n++ ? { data: null, error: { message: 'timeout' } } : { data: Array(PAGE_ROWS).fill(0), error: null })
  await assertRejects(() => allRows(page), Error, 'timeout')
})

Deno.test('isDue: a source is failing only after FAILING_AFTER bad polls in a row, then polled hourly', () => {
  const now = Date.parse('2026-11-30T07:00:00Z')
  const ago = (ms: number) => new Date(now - ms).toISOString()
  assertEquals(isDue({ poll_errors: FAILING_AFTER - 1, last_polled_at: ago(60_000) }, now), true)
  assertEquals(isDue({ poll_errors: FAILING_AFTER, last_polled_at: ago(60_000) }, now), false)
  assertEquals(isDue({ poll_errors: FAILING_AFTER, last_polled_at: ago(FAILING_RETRY_MS + 1) }, now), true)
  assertEquals(isDue({ poll_errors: 9, last_polled_at: null }, now), true)
  assertEquals([isFailing({ poll_errors: 2, last_polled_at: null }), isFailing({ poll_errors: 3, last_polled_at: null })], [false, true])
})

Deno.test('deadline: passed once its time is up; left never below 0', () => {
  const past = deadline(1000, Date.now() - 2000)
  assertEquals([past.passed(), past.left(), past.elapsed() >= 2000], [true, 0, true])
  const future = deadline(60_000)
  assertEquals([future.passed(), future.left() > 59_000], [false, true])
})
