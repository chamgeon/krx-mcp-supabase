// Database tests: screen_stocks, the prices / available_dates views and the trading_days triggers, against the LOCAL
// Supabase stack loaded with supabase/seed.sql (see the stock list there).
//
//   open -a Docker && supabase start      # once per session
//   supabase db reset                     # optional: back to a clean seed
//   deno task test:db
//
// Never runs against production: the URL must be localhost (these tests insert and delete rows).

import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1.0.19'
import { createClient } from 'npm:@supabase/supabase-js@2.119.0'
import { analyze, type Row } from '../functions/mcp/analyze.ts'
import { KILLED_ERROR, monitored, sweepKilled, refuse, SECRET_HEADER, WRONG_SECRET } from '../functions/_shared/ops.ts'

const URL = Deno.env.get('LOCAL_SUPABASE_URL') ?? 'http://127.0.0.1:54321'
// The service role key every local Supabase stack uses (public demo value, not a secret)
const KEY = Deno.env.get('LOCAL_SUPABASE_SERVICE_ROLE_KEY') ??
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(URL)) throw new Error(`refusing to run DB tests against ${URL}`)

const db = createClient(URL, KEY, { auth: { persistSession: false } })

const DAY = '2026-11-13' // last KRX day in the seed
const LIVE_DAY = '2026-11-16' // provisional KIS day in the seed

type Screened = {
  isu_cd: string
  history_days: number
  trdval_ratio: number | null
  volume_ratio: number | null
  trdval_up_days: number
  price_up_days: number
  price_down_days: number
  volatility: number | null
  sideways_range_pct: number | null
  sideways_trdval_growth: number | null
  high_20: number | null
  breakout_20: boolean | null
  breakout_60: boolean | null
  breakout_120: boolean | null
}

async function screen(params: Record<string, unknown> = {}): Promise<Screened[]> {
  const { data, error } = await db.rpc('screen_stocks', { p_date: DAY, ...params })
  if (error) throw new Error(`screen_stocks: ${error.message}`)
  // numeric columns can come back as strings; normalize them (but not 종목코드, which is text that looks numeric)
  const TEXT = new Set(['bas_dd', 'isu_cd', 'isu_nm', 'market'])
  return (data as Record<string, unknown>[]).map((r) =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [k, !TEXT.has(k) && typeof v === 'string' ? Number(v) : v]))
  ) as Screened[]
}
const codes = (rows: { isu_cd: string }[]) => rows.map((r) => r.isu_cd).sort()

// Fails with a clear message when the local stack isn't up or wasn't seeded, instead of 20 confusing failures
Deno.test({
  name: 'local stack is up and seeded',
  fn: async () => {
    const { data, error } = await db.from('daily_prices').select('isu_cd').eq('bas_dd', DAY)
    assert(!error, `can't reach the local DB (${error?.message}). Run: supabase start`)
    assertEquals(data?.length, 12, 'seed not loaded or outdated. Run: supabase db reset')
  },
})

// ---- screen_stocks filters ------------------------------------------------------------------------

Deno.test('default: every traded stock, the halted one excluded', async () => {
  assertEquals(codes(await screen()), [
    '900001', '900002', '900003', '900005', '900006', '900007', '900008', '900009', '900010', '900011', '900012',
  ])
})

Deno.test('include_untraded adds the halted stock, with no breakout', async () => {
  const rows = await screen({ p_include_untraded: true, p_breakout_days: [20] })
  // the breakout filter drops it, so ask without the filter too
  assert(!codes(rows).includes('900004'))
  const halted = (await screen({ p_include_untraded: true })).find((r) => r.isu_cd === '900004')
  assert(halted, 'halted stock missing with include_untraded')
  assertEquals(halted.breakout_20, null)
})

Deno.test('market filter', async () => {
  assertEquals(codes(await screen({ p_market: 'KOSDAQ' })), ['900002', '900006', '900008', '900011'])
})

Deno.test('fluc_rt and mktcap filters', async () => {
  assertEquals(codes(await screen({ p_min_fluc_rt: 5 })), ['900001', '900007', '900008', '900009'])
  assertEquals(codes(await screen({ p_min_mktcap: 500_000_000_000 })), ['900001'])
})

Deno.test('breakouts over 20, 60 and 120 days', async () => {
  // 돌파전자 / 급등테크 / 대형강세 jump out of a flat range; 상승제약 rises every day, so it also closes above every prior high
  const rows = await screen({ p_breakout_days: [20, 60, 120] })
  assertEquals(codes(rows), ['900001', '900005', '900008', '900009'])
  const b = rows.find((r) => r.isu_cd === '900001')!
  assertEquals([b.high_20, b.breakout_20, b.breakout_60, b.breakout_120], [10100, true, true, true])
})

Deno.test('거래대금 / 거래량 spike ratio', async () => {
  const rows = await screen({ p_min_trdval_ratio: 3 })
  assertEquals(codes(rows), ['900002'])
  assertEquals(rows[0].trdval_ratio, 5)
  assertEquals(codes(await screen({ p_min_volume_ratio: 3 })), ['900002'])
})

Deno.test('box with rising 거래대금', async () => {
  const rows = await screen({ p_max_sideways_range: 5, p_min_sideways_trdval_growth: 1.9 })
  assertEquals(codes(rows), ['900003'])
  assertEquals(rows[0].sideways_range_pct, 1.51) // (20,200 − 19,900) / 19,900
  assertEquals(rows[0].sideways_trdval_growth, 2)
})

Deno.test('up streaks are capped at the short window (20 days)', async () => {
  const rows = await screen({ p_min_price_up_days: 10 })
  assertEquals(codes(rows), ['900005'])
  assertEquals(rows[0].price_up_days, 20)
})

Deno.test('volatility filter', async () => {
  // 변동금속 swings ±5% daily; 박스화학 jumped +34% into its box 19 days ago and 급등테크 +30% today, both inside the
  // 20-day window
  const rows = await screen({ p_min_volatility: 4 })
  assertEquals(codes(rows), ['900003', '900007', '900008'])
  const v = rows.find((r) => r.isu_cd === '900007')!.volatility!
  assert(v > 4 && v < 6, `volatility ${v}`)
})

Deno.test('new listing: short history gives nulls, not errors', async () => {
  const r = (await screen()).find((r) => r.isu_cd === '900006')!
  assertEquals(r.history_days, 10)
  assertEquals(r.breakout_20, null)
  assertEquals(r.sideways_range_pct, null) // fewer days than the 20-day box
  assertEquals(r.trdval_ratio, 1) // average of the 9 prior days
})

Deno.test('edge cases: rounding boundary and a tie with the prior high', async () => {
  const rows = await screen({ p_include_untraded: true })
  const round = rows.find((r) => r.isu_cd === '900010')!
  // 1.005 exactly: half up to 1.01 (floating point would give 1.0049999… and round down)
  assertEquals([round.trdval_ratio, round.volume_ratio], [1.01, 1.01])
  const tie = rows.find((r) => r.isu_cd === '900011')!
  assertEquals([tie.high_20, tie.breakout_20], [10000, false]) // close = prior high: not a breakout
})

Deno.test('sort and limit', async () => {
  const rows = await screen({ p_sort: 'trdval_ratio', p_limit: 2 })
  assertEquals(rows.length, 2)
  assertEquals(rows[0].isu_cd, '900002')
})

Deno.test('no date means the latest day, including a provisional one', async () => {
  const { data, error } = await db.rpc('screen_stocks', {})
  if (error) throw new Error(error.message)
  assertEquals((data as { bas_dd: string }[])[0].bas_dd, LIVE_DAY)
})

// ---- screen_stocks vs. analyze_stock --------------------------------------------------------------
// The two compute the same metrics in different languages (SQL vs. TypeScript). If one changes without the other,
// screen_stocks finds a stock that analyze_stock then describes differently.

Deno.test('screen_stocks and analyze() agree on every seeded stock', async () => {
  const screened = await screen({ p_include_untraded: true, p_breakout_days: null })
  const withLong = await screen({ p_include_untraded: true, p_breakout_days: [120], p_limit: 500 })
  // breakout_60/120 are only computed when asked for; the [120] filter drops non-breakouts, so look them up per stock
  const mismatches: string[] = []
  for (const s of screened) {
    // Same query as the analyze_stock tool
    const { data, error } = await db.from('prices').select('*').eq('isu_cd', s.isu_cd).lte('bas_dd', DAY)
      .order('bas_dd', { ascending: false }).limit(250)
    if (error) throw new Error(error.message)
    const a = analyze(data as Row[], { avg_days: 20, spike_ratio: 2, sideways_days: 20, sideways_max_range: 15 })
    const long = withLong.find((r) => r.isu_cd === s.isu_cd)
    // [field, analyze() value, screen_stocks value]
    const pairs: [string, unknown, unknown][] = [
      ['trdval_ratio', a.trading_value.ratio_vs_avg, s.trdval_ratio],
      ['volume_ratio', a.volume.ratio_vs_avg, s.volume_ratio],
      // analyze() counts the whole history; screen_stocks caps streaks at the 20-day window
      ['trdval_up_days', Math.min(a.trading_value.consecutive_up_days, 20), s.trdval_up_days],
      ['price_up_days', Math.min(a.streaks.consecutive_up_days, 20), s.price_up_days],
      ['price_down_days', Math.min(a.streaks.consecutive_down_days, 20), s.price_down_days],
      ['volatility', a.volatility.daily_stddev_20d_pct, s.volatility],
      ['sideways_range_pct', a.consolidation?.range_pct ?? null, s.sideways_range_pct],
      ['sideways_trdval_growth', a.consolidation?.trdval_growth ?? null, s.sideways_trdval_growth],
      ['high_20', a.breakouts.d20?.prior_high ?? null, s.high_20],
      // null (not enough history / no trades) and false both mean "no breakout"
      ['breakout_20', a.breakouts.d20?.breakout === true, s.breakout_20 === true],
      ['breakout_120', a.breakouts.d120?.breakout === true, long?.breakout_120 === true],
    ]
    for (const [field, av, sv] of pairs) {
      if (av !== sv) mismatches.push(`${s.isu_cd} ${a.name} ${field}: analyze=${av} screen_stocks=${sv}`)
    }
  }
  assertEquals(mismatches, [])
})

// ---- views and triggers ---------------------------------------------------------------------------

Deno.test('prices view hides live rows for days KRX already published', async () => {
  const { data, error } = await db.from('prices').select('close, source').eq('bas_dd', DAY).eq('isu_cd', '900001')
  if (error) throw new Error(error.message)
  assertEquals(data, [{ close: 11000, source: 'krx' }]) // not the stale KIS row (99,999)
})

Deno.test('available_dates: final KRX day vs. provisional KIS day', async () => {
  const { data, error } = await db.from('available_dates').select('*').in('bas_dd', [DAY, LIVE_DAY]).order('bas_dd')
  if (error) throw new Error(error.message)
  assertEquals(data!.map((d) => [d.bas_dd, d.row_count, d.final]), [[DAY, 12, true], [LIVE_DAY, 11, false]])
  assert(data![1].as_of, 'provisional day should have as_of')
})

Deno.test('trading_days follows inserts and deletes on daily_prices', async () => {
  const day = '2026-11-14' // not in the seed
  const row = (isu_cd: string) => ({ bas_dd: day, isu_cd, isu_nm: 'tmp', market: 'KOSPI', close: 1, trdval: 1 })
  const count = async () => (await db.from('trading_days').select('row_count').eq('bas_dd', day)).data?.[0]?.row_count
  try {
    const ins = await db.from('daily_prices').insert([row('999991'), row('999992')])
    if (ins.error) throw new Error(ins.error.message)
    assertEquals(await count(), 2)
    await db.from('daily_prices').delete().eq('bas_dd', day).eq('isu_cd', '999991')
    assertEquals(await count(), 1)
    await db.from('daily_prices').delete().eq('bas_dd', day)
    assertEquals(await count(), undefined) // day removed once empty
  } finally {
    await db.from('daily_prices').delete().eq('bas_dd', day)
  }
})

import { writeDay } from '../functions/krx-ingest/write.ts'
import type { PriceRow } from '../functions/krx-ingest/parse.ts'

Deno.test('writeDay: a first load that fails part-way is removed again; a day already loaded keeps its rows', async () => {
  const day = '2026-11-15' // not in the seed
  const rows = Array.from({ length: 1500 }, (_, i) =>
    ({ bas_dd: day, isu_cd: `9${String(i).padStart(5, '0')}`, isu_nm: 'tmp', market: 'KOSPI', close: 1, trdval: 1 }) as unknown as PriceRow)
  const broken = rows.map((r, i) => (i === 1200 ? { ...r, isu_nm: null } as unknown as PriceRow : r)) // fails the 2nd request
  const count = async () => (await db.from('trading_days').select('row_count').eq('bas_dd', day)).data?.[0]?.row_count
  try {
    // first load, second request fails: the first 1,000 rows are removed, so the day isn't a short final day
    let msg = ''
    await writeDay(db, day, broken).catch((e) => (msg = e.message))
    assertStringIncludes(msg, `upsert ${day} failed after 1000 of 1500 rows`)
    assertStringIncludes(msg, 'removed them, retried next run')
    assertEquals(await count(), undefined)
    // the retry works
    await writeDay(db, day, rows)
    assertEquals(await count(), 1500)
    // a day already loaded: a failure part-way leaves its rows (the written ones are the same numbers again)
    msg = ''
    await writeDay(db, day, broken).catch((e) => (msg = e.message))
    assertStringIncludes(msg, `upsert ${day}: `)
    assertEquals(await count(), 1500)
  } finally {
    await db.from('daily_prices').delete().eq('bas_dd', day)
  }
})

// ---- telegram sync against a changed page format ----------------------------------------------------
// Runs the real syncChannel on the local DB with t.me answered by a fake page (fetch is stubbed for t.me only; the
// Supabase client still talks to the local stack). Seeded testchannel_a has posts 1 and 2.

import { syncChannel } from '../functions/_shared/telegram.ts'

const post = (id: number, textClass: string, msgClass = 'tgme_widget_message', edited = false) => `
<div class="${msgClass}" data-post="testchannel_a/${id}">
  <div class="tgme_widget_message_bubble">
    <div class="${textClass}">changed format ${id}</div>
    <span class="tgme_widget_message_views">10</span>
    <span class="tgme_widget_message_meta">${edited ? 'edited ' : ''}<a class="tgme_widget_message_date"><time datetime="2026-11-13T0${id}:00:00+00:00"></time></a></span>
  </div>
</div>`
const page = (body: string) => `<html><head><meta property="og:title" content="Test Channel A"></head><body>${body}</body></html>`

async function syncWithPage(html: string) {
  const realFetch = globalThis.fetch
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.startsWith('https://t.me/')) return Promise.resolve(new Response(html, { status: 200 }))
    return realFetch(input, init)
  }) as typeof fetch
  try {
    return await syncChannel(db, 'testchannel_a', { maxPages: 1 })
  } finally {
    globalThis.fetch = realFetch
  }
}

async function channelState() {
  const { data } = await db.from('telegram_channels').select('last_error, poll_errors').eq('username', 'testchannel_a').single()
  const { data: msgs } = await db.from('telegram_messages').select('msg_id, text').eq('username', 'testchannel_a').order('msg_id')
  return { ...data, msgs }
}

// Put the seeded channel back exactly, so later runs (and the MCP tests) see it as before and never poll t.me
async function restoreChannel() {
  await db.from('telegram_channels').update({ last_error: null, poll_errors: 0, last_msg_id: 2, last_polled_at: '2100-01-01T00:00:00Z' })
    .eq('username', 'testchannel_a')
  await db.from('telegram_messages').update({ text: '돌파전자 신고가 돌파, HBM 수주 기대' }).eq('username', 'testchannel_a').eq('msg_id', 1)
  await db.from('telegram_messages').update({ text: '급증바이오 거래대금 급증' }).eq('username', 'testchannel_a').eq('msg_id', 2)
}

Deno.test({
  name: 'telegram: renamed message class → channel marked failing, posts untouched',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    try {
      const r = await syncWithPage(page(post(1, 'tgme_widget_message_text', 'tgme_message') + post(2, 'tgme_widget_message_text', 'tgme_message')))
      assertEquals(r.ok, false)
      assert(r.error?.includes('parsed 0 of 2 posts'), r.error)
      const s = await channelState()
      assert(s.last_error?.includes('page format changed'), s.last_error ?? 'no last_error')
      assertEquals(s.poll_errors, 1)
      assertEquals(s.msgs?.map((m) => m.text), ['돌파전자 신고가 돌파, HBM 수주 기대', '급증바이오 거래대금 급증'])
    } finally {
      await restoreChannel()
    }
  },
})

Deno.test({
  name: 'telegram: renamed text class → stored text is kept',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    try {
      // Only 2 posts on the page (pageProblems needs 5+ to call it a format change), so the sync goes through
      const r = await syncWithPage(page(post(1, 'tgme_widget_message_body') + post(2, 'tgme_widget_message_body')))
      assertEquals(r.ok, true, r.error)
      const s = await channelState()
      assertEquals(s.msgs?.map((m) => m.text), ['돌파전자 신고가 돌파, HBM 수주 기대', '급증바이오 거래대금 급증'])
    } finally {
      await restoreChannel()
    }
  },
})

Deno.test({
  name: 'telegram: newest page empty for a channel that had posts → failing, not "no new posts"',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    try {
      // Even the data-post markers are gone (e.g. renamed attribute), so only the "had posts before" check can tell
      const r = await syncWithPage(page('<div class="something_new">post</div>'))
      assertEquals(r.ok, false)
      assert(r.error?.includes('channel had posts before'), r.error)
    } finally {
      await restoreChannel()
    }
  },
})

// ---- telegram: one database request per poll (telegram_save_poll, migration 20261210000000) ------------------------
// Each supabase-js request is one ~2.6 KB API log entry (log 2026-12-10), so a poll saves everything in one call.

Deno.test({
  name: 'telegram: a poll with `known` given is one database request; new post stored, edited one updated, others untouched',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const realFetch = globalThis.fetch
    const dbRequests: string[] = []
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.startsWith('https://t.me/')) {
        // post 1: text differs but not marked edited (left as stored); post 2: marked edited; post 3: new
        const html = page(post(1, 'tgme_widget_message_text') + post(2, 'tgme_widget_message_text', undefined, true) + post(3, 'tgme_widget_message_text'))
        return Promise.resolve(new Response(html, { status: 200 }))
      }
      dbRequests.push(`${init?.method ?? 'GET'} ${new globalThis.URL(url).pathname}`)
      return realFetch(input, init)
    }) as typeof fetch
    try {
      const r = await syncChannel(db, 'testchannel_a', { maxPages: 1, known: 2 })
      globalThis.fetch = realFetch
      assertEquals([r.ok, r.new_posts, r.pages], [true, 1, 1], r.error)
      assertEquals(dbRequests, ['POST /rest/v1/rpc/telegram_save_poll'])
      const s = await channelState()
      assertEquals(s.msgs?.map((m) => [m.msg_id, m.text]), [[1, '돌파전자 신고가 돌파, HBM 수주 기대'], [2, 'changed format 2'], [3, 'changed format 3']])
      const { data: ch } = await db.from('telegram_channels').select('last_msg_id, last_error, poll_errors, title').eq('username', 'testchannel_a').single()
      assertEquals(ch, { last_msg_id: 3, last_error: null, poll_errors: 0, title: 'Test Channel A' })
    } finally {
      globalThis.fetch = realFetch
      await db.from('telegram_messages').delete().eq('username', 'testchannel_a').eq('msg_id', 3)
      await restoreChannel()
    }
  },
})

Deno.test({
  name: 'telegram_save_poll: known posts written again only when marked edited and changed; empty text kept; duplicates ok',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const p = (msg_id: number, text: string, edited = false) =>
      ({ msg_id, ts: `2026-11-13T0${msg_id}:00:00Z`, text, views: 5, forwarded_from: null, has_media: false, links: [], edited })
    const posts = async () =>
      (await db.from('telegram_messages').select('msg_id, text, gated_at').eq('username', 'testchannel_a').order('msg_id')).data
        ?.map((m) => [m.msg_id, m.text, m.gated_at === null])
    const gateAll = () => db.from('telegram_messages').update({ gated_at: new Date().toISOString() }).eq('username', 'testchannel_a')
    try {
      await gateAll()
      // post 3 exists already but is above `known` (last_msg_id lagged); it parses empty now, so its text is kept
      await db.from('telegram_messages').insert({ username: 'testchannel_a', msg_id: 3, ts: '2026-11-13T03:00:00Z', text: 'old 3' })
      // `views` is still sent by a telegram-ingest deployed before 20261215000000: ignored
      const { error } = await db.rpc('telegram_save_poll', {
        p_channel: 'testchannel_a',
        p_posts: [p(1, 'edited text', true), p(2, ''), p(2, ''), p(3, ''), p(4, 'new 4')],
        p_known: 2,
        p_last_msg_id: 4,
      })
      assertEquals(error, null)
      assertEquals(await posts(), [
        [1, 'edited text', true], // marked edited, text changed: written, gated again
        [2, '급증바이오 거래대금 급증', false], // not marked edited: not touched
        [3, 'old 3', true], // parsed empty: stored text kept
        [4, 'new 4', true],
      ])
      const { data: ch } = await db.from('telegram_channels').select('last_msg_id, title, backfill_before').eq('username', 'testchannel_a').single()
      assertEquals(ch, { last_msg_id: 4, title: 'Test Channel A', backfill_before: null })
      // the next poll: post 1 still marked edited but unchanged (no-op, stays gated); post 2 reads differently without
      // the edited mark (left as stored); post 4 edited again (written, gated again)
      await gateAll()
      const again = await db.rpc('telegram_save_poll', {
        p_channel: 'testchannel_a',
        p_posts: [p(1, 'edited text', true), p(2, 'parser reads it differently'), p(4, 'new 4, edited', true)],
        p_known: 4,
        p_last_msg_id: 4,
      })
      assertEquals(again.error, null)
      assertEquals(await posts(), [
        [1, 'edited text', false],
        [2, '급증바이오 거래대금 급증', false],
        [3, 'old 3', false],
        [4, 'new 4, edited', true],
      ])
    } finally {
      await db.from('telegram_messages').delete().eq('username', 'testchannel_a').in('msg_id', [3, 4])
      await db.from('telegram_messages').update({ gated_at: null }).eq('username', 'testchannel_a')
      await restoreChannel()
    }
  },
})

// ---- telegram background backfill (syncChannel + backfillChannel) --------------------------------------------------
// A fake channel with posts 1–200, one an hour, newest at 2026-11-13T00:00Z; t.me pages are 20 posts, ?before=<id>
// gives the 20 before it. Every post mentions 900001, so tagging is visible.

import { backfillChannel } from '../functions/_shared/telegram.ts'

const BF = 'testchannel_bf'
const BF_NEWEST = Date.parse('2026-11-13T00:00:00Z')
const bfTs = (id: number) => new Date(BF_NEWEST - (200 - id) * 3600_000).toISOString()
const bfPage = (before?: number) => {
  const top = Math.min(200, (before ?? 201) - 1)
  const ids = Array.from({ length: Math.max(0, Math.min(20, top)) }, (_, i) => top - 19 + i).filter((id) => id >= 1)
  return page(ids.map((id) => `
<div class="tgme_widget_message" data-post="${BF}/${id}">
  <div class="tgme_widget_message_bubble">
    <div class="tgme_widget_message_text">post ${id} 900001</div>
    <span class="tgme_widget_message_views">10</span>
    <a class="tgme_widget_message_date"><time datetime="${bfTs(id)}"></time></a>
  </div>
</div>`).join(''))
}

// Runs fn with t.me/s/testchannel_bf answered by the fake channel (or by `answer`, e.g. a redirect), and the channel
// row present; removes the channel and its posts afterwards. Returns the pages requested (before= values).
async function withBfChannel(fn: (requested: (number | null)[]) => Promise<void>, answer?: () => Response) {
  const requested: (number | null)[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.startsWith(`https://t.me/s/${BF}`)) {
      const before = new globalThis.URL(url).searchParams.get('before')
      requested.push(before ? Number(before) : null)
      return Promise.resolve(answer ? answer() : new Response(bfPage(before ? Number(before) : undefined), { status: 200 }))
    }
    return realFetch(input, init)
  }) as typeof fetch
  try {
    await db.from('telegram_channels').delete().eq('username', BF)
    const { error } = await db.from('telegram_channels').insert({ username: BF })
    if (error) throw new Error(error.message)
    await fn(requested)
  } finally {
    globalThis.fetch = realFetch
    await db.from('telegram_channels').delete().eq('username', BF)
  }
}

async function bfState() {
  const { data } = await db.from('telegram_channels')
    .select('backfill_before, backfill_oldest_ts, backfill_since, backfill_pages, last_msg_id').eq('username', BF).single()
  const { data: msgs } = await db.from('telegram_messages').select('msg_id, stock_codes, gated_at').eq('username', BF).order('msg_id')
  return { ...data!, ids: (msgs ?? []).map((m) => m.msg_id), msgs: msgs ?? [] }
}

const bfTest = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name: `telegram backfill: ${name}`, sanitizeResources: false, sanitizeOps: false, fn })

bfTest('first page only, then the background part stops at the 8-page cap', async () => {
  await withBfChannel(async (requested) => {
    const since = '2026-01-01T00:00:00Z' // far back: the page cap ends it
    const r = await syncChannel(db, BF, { sinceTs: since, maxPages: 1 })
    assertEquals([r.ok, r.pages, r.new_posts, r.backfill_pending], [true, 1, 20, true], r.error)
    let s = await bfState()
    assertEquals([s.backfill_before, s.backfill_pages, s.last_msg_id], [181, 1, 200])
    assertEquals(new Date(s.backfill_oldest_ts!).toISOString(), bfTs(181))
    assertEquals(s.ids.length, 20)

    const b = await backfillChannel(db, BF, { pauseMs: 0 })
    assertEquals([b.ok, b.pages, b.new_posts, b.done], [true, 7, 140, true], b.error)
    assertEquals(requested, [null, 181, 161, 141, 121, 101, 81, 61])
    s = await bfState()
    assertEquals([s.backfill_before, s.backfill_oldest_ts, s.backfill_since, s.backfill_pages], [null, null, null, 8])
    assertEquals([s.ids.length, s.ids[0], s.ids.at(-1)], [160, 41, 200])
    // stored untagged: the gate (telegram-ingest) tags them
    assert(s.msgs.every((m) => !m.stock_codes.length && m.gated_at === null), 'backfilled posts wait for the gate')

    // Nothing pending any more: a second call fetches nothing
    const again = await backfillChannel(db, BF, { pauseMs: 0 })
    assertEquals([again.done, again.pages, requested.length], [true, 0, 8])
  })
})

bfTest('stops once posts reach the 30-day mark', async () => {
  await withBfChannel(async (requested) => {
    await syncChannel(db, BF, { sinceTs: bfTs(145), maxPages: 1 })
    const b = await backfillChannel(db, BF, { pauseMs: 0 })
    assertEquals([b.ok, b.pages, b.done], [true, 2, true], b.error) // 161–180, then 141–160 reaches post 145
    assertEquals(requested, [null, 181, 161])
    assertEquals((await bfState()).backfill_before, null)
  })
})

bfTest('a first page that already reaches the 30-day mark leaves no backfill', async () => {
  await withBfChannel(async (requested) => {
    const r = await syncChannel(db, BF, { sinceTs: bfTs(190), maxPages: 1 }) // posts 181–200 reach post 190
    assertEquals([r.ok, r.backfill_pending], [true, undefined], r.error)
    assertEquals((await bfState()).backfill_before, null)
    assertEquals(requested, [null])
  })
})

bfTest('resume claims only a stalled backfill, and continues from saved progress', async () => {
  await withBfChannel(async (requested) => {
    await syncChannel(db, BF, { sinceTs: '2026-01-01T00:00:00Z', maxPages: 1 })
    // Just started (backfill_at = now): the background job owns it
    const busy = await backfillChannel(db, BF, { resume: true, pauseMs: 0 })
    assertEquals([busy.pages, busy.skipped], [0, 'no stalled backfill (done, or still running)'])
    // Interrupted after 3 pages in all: idle for 10 minutes, next page before post 141
    await db.from('telegram_channels')
      .update({ backfill_before: 141, backfill_pages: 3, backfill_at: new Date(Date.now() - 600_000).toISOString() })
      .eq('username', BF)
    const r = await backfillChannel(db, BF, { resume: true, pauseMs: 0 })
    assertEquals([r.ok, r.pages, r.done], [true, 5, true], r.error)
    assertEquals(requested.slice(1), [141, 121, 101, 81, 61])
  })
})

bfTest('a failing page keeps the backfill pending but counts towards the cap', async () => {
  let fail = false
  await withBfChannel(async () => {
    await syncChannel(db, BF, { sinceTs: '2026-01-01T00:00:00Z', maxPages: 1 })
    fail = true
    const r = await backfillChannel(db, BF, { pauseMs: 0 })
    assertEquals([r.ok, r.pages, r.done], [false, 1, false])
    assert(r.error?.includes('no public preview'), r.error)
    const s = await bfState()
    assertEquals([s.backfill_before, s.backfill_pages], [181, 2])
  }, () => fail ? new Response(null, { status: 302, headers: { location: `https://t.me/${BF}` } }) : new Response(bfPage(), { status: 200 }))
})

// ---- ingest run record and failure alerts (functions/_shared/ops.ts) --------------------------------------------

// Runs `monitored` against the local DB with Telegram's API stubbed (only api.telegram.org; the DB client keeps the
// real fetch). Returns the alerts that would have been sent.
async function withTelegramStub<T>(fn: () => Promise<T>): Promise<{ result: T; alerts: string[] }> {
  const alerts: string[] = []
  const realFetch = globalThis.fetch
  // (URL is this file's local Supabase address, so the URL class isn't named here)
  globalThis.fetch = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!url.startsWith('https://api.telegram.org/')) return realFetch(input, init)
    alerts.push(JSON.parse(String(init?.body)).text)
    return Promise.resolve(Response.json({ ok: true }))
  }
  Deno.env.set('TELEGRAM_BOT_TOKEN', 'test-token')
  Deno.env.set('TELEGRAM_CHAT_ID', '1')
  try {
    return { result: await fn(), alerts }
  } finally {
    globalThis.fetch = realFetch
    Deno.env.delete('TELEGRAM_BOT_TOKEN')
    Deno.env.delete('TELEGRAM_CHAT_ID')
  }
}

async function runsOf(job: string) {
  const { data, error } = await db.from('ingest_runs').select('*').eq('job', job).order('id')
  if (error) throw new Error(error.message)
  return data!
}

Deno.test('monitored: a run is recorded with its answer; a request without the secret is not', async () => {
  const job = `test-${crypto.randomUUID()}`
  try {
    const ok = monitored(job, db, () => Promise.resolve(Response.json({ date: '20261117', rows: 2771 })))
    const unauthorized = monitored(job, db, () => Promise.resolve(new Response('unauthorized', { status: 401 })))
    const { alerts } = await withTelegramStub(async () => {
      assertEquals((await ok(new Request('http://x'))).status, 200)
      assertEquals((await unauthorized(new Request('http://x'))).status, 401)
    })
    const runs = await runsOf(job)
    assertEquals(runs.length, 1)
    assertEquals([runs[0].ok, runs[0].status, runs[0].summary, runs[0].error, runs[0].alerted],
      [true, 200, { date: '20261117', rows: 2771 }, null, false])
    assert(Number.isInteger(runs[0].ms))
    assertEquals(alerts, [])
  } finally {
    await db.from('ingest_runs').delete().eq('job', job)
  }
})

Deno.test('monitored: a wrong secret (our cron after a secret change) is a failed run and alerts; none is not a run', async () => {
  const job = `test-${crypto.randomUUID()}`
  try {
    const guarded = monitored(job, db, (req) => Promise.resolve(refuse(req, 'right') ?? Response.json({ ok: true })))
    const { alerts } = await withTelegramStub(async () => {
      assertEquals((await guarded(new Request('http://x'))).status, 401) // a stranger: no row
      assertEquals((await guarded(new Request('http://x', { headers: { [SECRET_HEADER]: 'old' } }))).status, 401)
      assertEquals((await guarded(new Request('http://x', { headers: { [SECRET_HEADER]: 'right' } }))).status, 200)
    })
    const runs = await runsOf(job)
    assertEquals(runs.map((r) => [r.ok, r.status, r.error, r.alerted]), [[false, 401, WRONG_SECRET, true], [true, 200, null, false]])
    assertEquals(alerts.length, 1)
    assertStringIncludes(alerts[0], 'wrong x-ingest-secret')
  } finally {
    await db.from('ingest_runs').delete().eq('job', job)
  }
})

Deno.test('monitored: a failure alerts once per hour; a thrown error is a failed run', async () => {
  const job = `test-${crypto.randomUUID()}`
  try {
    const failing = monitored(job, db, () => Promise.resolve(Response.json({ error: 'refused snapshot: test' }, { status: 500 })))
    const throwing = monitored(job, db, () => Promise.reject(new Error('boom')))
    const { alerts } = await withTelegramStub(async () => {
      assertEquals((await failing(new Request('http://x'))).status, 500)
      assertEquals((await failing(new Request('http://x'))).status, 500) // within the hour: recorded, no alert
      assertEquals((await throwing(new Request('http://x'))).status, 500) // the answer is a 500, not an exception
    })
    const runs = await runsOf(job)
    assertEquals(runs.map((r) => [r.ok, r.error, r.alerted]), [
      [false, 'refused snapshot: test', true],
      [false, 'refused snapshot: test', false],
      [false, 'boom', false],
    ])
    assertEquals(alerts.length, 1)
    assert(alerts[0].includes(`❌ ${job} failed`) && alerts[0].includes('refused snapshot: test'), alerts[0])

    // an hour later, the next failure alerts again
    await db.from('ingest_runs').update({ started_at: new Date(Date.now() - 2 * 3600_000).toISOString() }).eq('job', job)
    const { alerts: later } = await withTelegramStub(() => failing(new Request('http://x')))
    assertEquals(later.length, 1)
  } finally {
    await db.from('ingest_runs').delete().eq('job', job)
  }
})

Deno.test('monitored: without the Telegram secrets the failure is still recorded, just not alerted', async () => {
  const job = `test-${crypto.randomUUID()}`
  try {
    const failing = monitored(job, db, () => Promise.resolve(Response.json({ error: 'x' }, { status: 500 })))
    await failing(new Request('http://x'))
    const runs = await runsOf(job)
    assertEquals(runs.map((r) => [r.ok, r.alerted]), [[false, false]])
  } finally {
    await db.from('ingest_runs').delete().eq('job', job)
  }
})

Deno.test('monitored: the row is written when the run starts (running, with progress) and completed at the end', async () => {
  const job = `test-${crypto.randomUUID()}`
  try {
    let during: Record<string, unknown>[] = []
    const handler = monitored(job, db, async (_req, run) => {
      await run.progress({ phase: 'kis_calls', kis_calls: 25 })
      during = await runsOf(job)
      return Response.json({ date: '20261118', rows: 2771 })
    })
    await withTelegramStub(() => handler(new Request('http://x')))
    assertEquals(during.map((r) => [r.ok, r.ms, r.summary]), [[null, null, { progress: { phase: 'kis_calls', kis_calls: 25 } }]])
    const runs = await runsOf(job)
    assertEquals(runs.map((r) => [r.id, r.ok, r.status, r.summary]), [[during[0].id, true, 200, { date: '20261118', rows: 2771 }]])
  } finally {
    await db.from('ingest_runs').delete().eq('job', job)
  }
})

Deno.test('monitored: a run stopped at the time limit is marked failed and alerted by the next run of any job', async () => {
  const stopped = `test-${crypto.randomUUID()}`
  const other = `test-${crypto.randomUUID()}`
  try {
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString()
    const { error } = await db.from('ingest_runs').insert([
      // started 10 minutes ago and never completed: stopped
      { job: stopped, started_at: ago(600), ok: null, summary: { progress: { phase: 'kis_calls', kis_calls: 50 } } },
      // started 30 s ago: still running, left alone
      { job: stopped, started_at: ago(30), ok: null },
    ])
    if (error) throw new Error(error.message)

    const next = monitored(other, db, () => Promise.resolve(Response.json({ polled: 0, results: [] })))
    const { alerts } = await withTelegramStub(() => next(new Request('http://x')))
    const rows = await runsOf(stopped)
    assertEquals(rows.map((r) => [r.ok, r.error, r.alerted, r.ms, r.status]), [
      [false, KILLED_ERROR, true, null, null],
      [null, null, false, null, null],
    ])
    assertEquals(alerts.length, 1)
    assert(alerts[0].includes(`❌ ${stopped} was stopped before it finished`) && alerts[0].includes('"kis_calls":50'), alerts[0])
    assertEquals((await runsOf(other)).map((r) => r.ok), [true])

    // Marked once: another sweep finds nothing to mark and sends nothing
    const { result, alerts: again } = await withTelegramStub(() => sweepKilled(db))
    assertEquals([result, again.length], [0, 0])
  } finally {
    await db.from('ingest_runs').delete().in('job', [stopped, other])
  }
})

Deno.test('monitored: an HTML error page is recorded and alerted as its title', async () => {
  const job = `test-${crypto.randomUUID()}`
  try {
    const page = '<!DOCTYPE html><html><head><title>supabase.co | 520: Web server is returning an unknown error</title></head></html>'
    const failing = monitored(job, db, () => Promise.resolve(Response.json({ error: `upsert 2026-11-18: ${page}` }, { status: 500 })))
    const { alerts } = await withTelegramStub(() => failing(new Request('http://x')))
    const want = 'upsert 2026-11-18: HTML error page (supabase.co | 520: Web server is returning an unknown error)'
    assertEquals((await runsOf(job)).map((r) => r.error), [want])
    assert(alerts[0].includes(want) && !alerts[0].includes('DOCTYPE'), alerts[0])
  } finally {
    await db.from('ingest_runs').delete().eq('job', job)
  }
})

Deno.test('monitored: alertOn skips the hourly alert for some failures (telegram-ingest: per-channel ones)', async () => {
  const job = `test-${crypto.randomUUID()}`
  const wholeRunFailed = (body: unknown) => !Array.isArray((body as { results?: unknown } | null)?.results)
  try {
    const channelFailed = monitored(job, db, () =>
      Promise.resolve(Response.json({ polled: 1, results: [{ channel: 'c', ok: false, error: 'x' }] }, { status: 500 })), {
      alertOn: wholeRunFailed,
    })
    const runFailed = monitored(job, db, () => Promise.resolve(Response.json({ error: 'db down' }, { status: 500 })), {
      alertOn: wholeRunFailed,
    })
    const { alerts } = await withTelegramStub(async () => {
      await channelFailed(new Request('http://x'))
      await runFailed(new Request('http://x'))
    })
    const runs = await runsOf(job)
    assertEquals(runs.map((r) => [r.ok, r.error, r.alerted]), [[false, 'c: x', false], [false, 'db down', true]])
    assertEquals(alerts.length, 1)
    assert(alerts[0].includes('db down'), alerts[0])
  } finally {
    await db.from('ingest_runs').delete().eq('job', job)
  }
})

// ---- Telegram gate (migration 20261119000000, telegram-ingest/gating.ts) ----

import type Anthropic from 'npm:@anthropic-ai/sdk@1.5.0'
import { gateBatch, refreshUsSymbols, X_POSTS } from '../functions/telegram-ingest/gating.ts'
import { GATE_VERSION } from '../functions/_shared/gate.ts'

const GATE_CH = 'testchannel_a'
const gatePost = (msg_id: number, text: string, extra: Record<string, unknown> = {}) =>
  ({ username: GATE_CH, msg_id, ts: `2026-11-1${msg_id % 2 ? 4 : 5}T00:00:00Z`, text, ...extra })
async function withGatePosts(rows: Record<string, unknown>[], fn: () => Promise<void>) {
  const { error } = await db.from('telegram_messages').insert(rows)
  if (error) throw new Error(error.message)
  try {
    await fn()
  } finally {
    await db.from('telegram_messages').delete().eq('username', GATE_CH).gte('msg_id', 2000)
  }
}
const getPost = async (msg_id: number) =>
  (await db.from('telegram_messages').select('text, label, stock_codes, us_tickers, events, gate_version, gated_at')
    .eq('username', GATE_CH).eq('msg_id', msg_id).single()).data!

Deno.test('gate trigger: a page stored again keeps the tags; an edit resets gated_at', async () => {
  const gated = { label: 'market', stock_codes: ['900001'], gate_version: 'v5', gated_at: '2026-11-15T00:00:00Z' }
  await withGatePosts([gatePost(2001, '돌파전자 강세', gated)], async () => {
    // a page fetched again, saved as a backfill page is (telegram_save_posts, all posts as new): nothing changes
    const save = (text: string, edited: boolean) => db.rpc('telegram_save_posts', {
      p_channel: GATE_CH, p_known: 0, p_posts: [{ msg_id: 2001, ts: gatePost(2001, '').ts, text, edited }],
    })
    assertEquals((await save('돌파전자 강세', false)).error, null)
    assertEquals((await getPost(2001)).stock_codes, ['900001'])
    assert((await getPost(2001)).gated_at)
    // an edit: gated again on the next run
    assertEquals((await save('돌파전자 급락', true)).error, null)
    assertEquals([(await getPost(2001)).text, (await getPost(2001)).gated_at], ['돌파전자 급락', null])
  })
})

Deno.test('telegram_events: active_from is required, 7 days before by default', async () => {
  const { data, error } = await db.from('telegram_events').insert({ id: 'test-default', description: 'x' }).select('active_from, created_at').single()
  if (error) throw new Error(error.message)
  try {
    const days = (Date.parse(data.created_at) - Date.parse(data.active_from)) / 86400_000
    assert(Math.abs(days - 7) < 0.01, `active_from is ${days} days before created_at`)
    const { error: e } = await db.from('telegram_events').update({ active_from: null }).eq('id', 'test-default')
    assert(e, 'active_from can be set to null')
  } finally {
    await db.from('telegram_events').delete().eq('id', 'test-default')
  }
})

Deno.test('gate: adding an event re-gates the posts in its window; editing it does not', async () => {
  const gated = { label: 'market', gate_version: 'v5', gated_at: '2026-11-15T00:00:00Z' }
  await withGatePosts([gatePost(2003, 'a', { ...gated, ts: '2026-11-14T00:00:00Z' }), gatePost(2005, 'b', { ...gated, ts: '2026-10-01T00:00:00Z' })], async () => {
    const { error } = await db.from('telegram_events').insert({ id: 'test-regate', description: 'x', active_from: '2026-11-10T00:00:00Z' })
    if (error) throw new Error(error.message)
    try {
      assertEquals((await getPost(2003)).gated_at, null) // after active_from
      assert((await getPost(2005)).gated_at) // before: untouched
      // an edit (description, dates) re-gates nothing: posts are reset by hand when that's wanted
      await db.from('telegram_messages').update({ gated_at: '2026-11-15T00:00:00Z' }).eq('username', GATE_CH).eq('msg_id', 2003)
      await db.from('telegram_events').update({ description: 'y', active_from: '2026-09-01T00:00:00Z' }).eq('id', 'test-regate')
      assert((await getPost(2003)).gated_at)
      assert((await getPost(2005)).gated_at)
    } finally {
      await db.from('telegram_events').delete().eq('id', 'test-regate')
    }
  })
})

// A stand-in for the Anthropic client: answers every post with `answer`, or fails. A call with images is recorded
// as "[N images]" before its text.
function fakeClaude(answer: (text: string) => unknown | Error) {
  const calls: string[] = []
  const client = {
    messages: {
      create: (req: { messages: { content: string | { type: string; text?: string }[] }[] }) => {
        const c = req.messages[0].content
        const text = typeof c === 'string'
          ? c
          : `[${c.filter((b) => b.type === 'image').length} images]\n${c.find((b) => b.type === 'text')?.text ?? ''}`
        calls.push(text)
        const a = answer(text)
        if (a instanceof Error) return Promise.reject(a)
        return Promise.resolve({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: JSON.stringify(a) }],
          usage: { input_tokens: 100, output_tokens: 20 },
        })
      },
    },
  }
  return { client: client as unknown as Anthropic, calls }
}

Deno.test({
  name: 'gateBatch: labels and checked tags are written back; an empty post is noise without a call',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    // Only the test posts are ungated during the test (the seed's are marked gated, then put back)
    const { data: seedRows } = await db.from('telegram_messages').select('username, msg_id').is('gated_at', null)
    const mark = (at: string | null) =>
      Promise.all((seedRows ?? []).map((r) => db.from('telegram_messages').update({ gated_at: at }).eq('username', r.username).eq('msg_id', r.msg_id)))
    await mark('2026-11-15T00:00:00Z')
    try {
      await withGatePosts([gatePost(2007, '엔비디아, 돌파전자 상승. MS 강세'), gatePost(2009, '')], async () => {
        const { client, calls } = fakeClaude(() => ({
          label: 'market',
          companies: [
            { written: '엔비디아', listed_name: 'NVIDIA', market: 'US', id: 'NVDA' },
            { written: '돌파전자', listed_name: '돌파전자', market: 'KR', id: '999999' }, // wrong code, right name
            { written: 'MS', listed_name: 'Microsoft', market: 'US', id: 'MS' }, // corrected to MSFT
          ],
          events: ['test-ipo', 'not-an-event'],
        }))
        const sum = await gateBatch(db, client, 10)
        assertEquals([sum.gated, sum.noise, sum.failed, sum.left, calls.length], [2, 1, 0, 0, 1])
        const p = await getPost(2007)
        assertEquals([p.label, p.stock_codes, p.us_tickers, p.events, p.gate_version], ['market', ['900001'], ['MSFT', 'NVDA'], ['test-ipo'], GATE_VERSION])
        assertEquals((await getPost(2009)).label, 'noise')
      })

      // A long post is gated as numbered parts; its chunks are stored with their own tags, and replaced when it's
      // gated again (gone once the post is short)
      const filler = (s: string) => `${s} ${'시장 해설 문장입니다. '.repeat(20)}`
      const digest = ['🌎 브리핑', '🇺🇸 아메리카', `• ${filler('엔비디아 강세.')}`, `• ${filler('돌파전자 수주.')}`,
        '🌍 중동', `• ${filler('유가 상승.')}`, `• ${filler('호르무즈 긴장.')}`, `• ${filler('앤트로픽 상장 준비.')}`, `• ${filler('기타 소식.')}`].join('\n\n')
      assert(digest.length > 1500, `digest is ${digest.length} characters`)
      await withGatePosts([gatePost(2017, digest)], async () => {
        const { client, calls } = fakeClaude((text) => ({
          label: 'market',
          companies: [
            { written: '엔비디아', listed_name: 'NVIDIA', market: 'US', id: 'NVDA' },
            { written: '돌파전자', listed_name: '돌파전자', market: 'KR', id: '900001' },
          ],
          events: [],
          ...(text.includes('[1]') ? { chunk_events: [{ part: 5, events: ['test-ipo'] }] } : {}),
        }))
        await gateBatch(db, client, 10)
        assert(calls[0].includes('[1]\n🌎 브리핑') && calls[0].includes('[6]\n'), 'the post went as numbered parts')
        const rows = (await db.from('telegram_chunks').select('idx, text, stock_codes, us_tickers, events')
          .eq('username', GATE_CH).eq('msg_id', 2017).order('idx')).data!
        assertEquals(rows.length, 6)
        assert(rows[0].text.startsWith('🌎 브리핑\n🇺🇸 아메리카\n• 엔비디아'))
        assertEquals(rows.map((r) => [r.us_tickers, r.stock_codes, r.events]), [
          [['NVDA'], [], []], [[], ['900001'], []], [[], [], []], [[], [], []], [[], [], ['test-ipo']], [[], [], []],
        ])
        const p = await getPost(2017)
        assertEquals([p.stock_codes, p.us_tickers, p.events], [['900001'], ['NVDA'], ['test-ipo']]) // the post: all of them
        // Edited short: gated again without parts, and its chunks are gone
        await db.from('telegram_messages').update({ text: '엔비디아 강세' }).eq('username', GATE_CH).eq('msg_id', 2017)
        await gateBatch(db, client, 10)
        assertEquals(calls[1].includes('[1]'), false)
        const { count } = await db.from('telegram_chunks').select('idx', { count: 'exact', head: true }).eq('username', GATE_CH).eq('msg_id', 2017)
        assertEquals(count, 0)
      })

      // A post with media and little text is gated with its images, even with no text at all; a longer one isn't
      // (its images aren't fetched); images that can't be fetched leave the post gated on its text
      const IMG = { media_type: 'image/jpeg' as const, data: 'AAAA' }
      await withGatePosts([
        gatePost(2019, '딸원 1,320', { has_media: true }),
        gatePost(2021, '', { has_media: true }),
        gatePost(2023, `엔비디아 ${'긴 설명 문장. '.repeat(10)}`, { has_media: true }),
        gatePost(2025, '일본 현상황', { has_media: true }),
      ], async () => {
        const asked: number[] = []
        const source = (ref: { source: string; msg_id?: number }) => {
          asked.push(ref.msg_id!)
          return ref.msg_id === 2025 ? Promise.reject(new Error('t.me/x: HTTP 500')) : Promise.resolve([IMG, IMG])
        }
        const { client, calls } = fakeClaude(() => ({ label: 'market', companies: [], events: [] }))
        const sum = await gateBatch(db, client, 10, undefined, undefined, source)
        assertEquals([sum.gated, sum.noise, sum.with_images, sum.failed, calls.length], [4, 0, 2, 0, 4])
        assertEquals(asked.sort(), [2019, 2021, 2025])
        assertEquals(sum.image_errors?.length, 1)
        const withImages = calls.filter((c) => c.startsWith('[2 images]'))
        assertEquals(withImages.length, 2)
        assert(withImages.every((c) => c.includes('images are attached') && !c.includes('not shown')), withImages[0])
        assert(calls.some((c) => c.includes('일본 현상황') && c.includes('Has an image or video (not shown)')), 'fetch failed: text only')
        assertEquals((await getPost(2021)).label, 'market') // no text, but its images were read
      })

      // Every call failing is reported as a gate error (the run fails and alerts); the post stays ungated
      await withGatePosts([gatePost(2011, 'x'), gatePost(2013, 'y'), gatePost(2015, 'z')], async () => {
        const { client } = fakeClaude(() => new Error('401 invalid x-api-key'))
        const sum = await gateBatch(db, client, 10)
        assertEquals([sum.gated, sum.failed, sum.left], [0, 3, 3])
        assert(sum.error?.includes('every call failed') && sum.error.includes('invalid x-api-key'), sum.error)
      })
    } finally {
      await mark(null)
    }
  },
})

Deno.test('refreshUsSymbols: replaces the list daily, refuses a list that came back cut', async () => {
  const file = (rows: string[], header: string) => [header, ...rows, 'File Creation Time: 1119202608:01||||||'].join('\n')
  const NASDAQ = 'Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares'
  const OTHER = 'ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol'
  const many = Array.from({ length: 5000 }, (_, i) => `T${String(i).padStart(4, '0')}|Test Corp ${i} - Common Stock|Q|N|N|100|N|N`)
  const fetcher = (rows: string[]) => ((url: string) =>
    Promise.resolve(new Response(url.includes('nasdaqlisted')
      ? file(['NVDA|NVIDIA Corporation - Common Stock|Q|N|N|100|N|N', ...rows], NASDAQ)
      : file(['MS|Morgan Stanley Common Stock|N|MS|N|100|N|MS'], OTHER)))) as unknown as typeof fetch
  const { data: before } = await db.from('us_symbols').select('ticker, name, exchange')
  try {
    // a fresh list: nothing to do. Marked fresh here: the seed's own time is when the local stack was reset, so a day
    // later it would be due, and this step would replace it (the test failed once per stack start until 11-30)
    await db.from('us_symbols').update({ updated_at: new Date().toISOString() }).neq('ticker', '')
    assertEquals(await refreshUsSymbols(db, fetcher(many)), { refreshed: false })
    await db.from('us_symbols').update({ updated_at: '2026-01-01T00:00:00Z' }).neq('ticker', '')
    // a cut list is refused and the stored one kept
    let msg = ''
    await refreshUsSymbols(db, fetcher([])).catch((e) => (msg = e.message))
    assert(msg.includes('only 2 US symbols'), msg)
    assertEquals((await db.from('us_symbols').select('ticker', { count: 'exact', head: true })).count, before!.length)
    // a full list replaces it: MSFT isn't in these files, so it's gone (delisted)
    assertEquals(await refreshUsSymbols(db, fetcher(many)), { refreshed: true, symbols: 5002 })
    const { data: msft } = await db.from('us_symbols').select('ticker').eq('ticker', 'MSFT')
    assertEquals(msft, [])
  } finally {
    await db.from('us_symbols').delete().neq('ticker', '')
    await db.from('us_symbols').insert(before!)
  }
})

Deno.test('eventsAt: an event is offered only to posts inside its window', async () => {
  const { eventsAt } = await import('../functions/telegram-ingest/gating.ts')
  const ev = [
    { id: 'open', description: 'x', active_from: '2026-01-01T00:00:00Z', active_to: null },
    { id: 'nov', description: 'x', active_from: '2026-11-01T00:00:00Z', active_to: null },
    { id: 'ended', description: 'x', active_from: '2026-10-01T00:00:00Z', active_to: '2026-10-15T00:00:00Z' },
  ]
  const ids = (ts: string) => eventsAt(ev, ts).map((e) => e.id)
  assertEquals(ids('2026-10-12T00:00:00Z'), ['open', 'ended'])
  assertEquals(ids('2026-11-19T00:00:00Z'), ['open', 'nov'])
  assertEquals(ids('2026-10-15T00:00:00Z'), ['open']) // active_to is exclusive
})

// ---- YouTube: polling (RSS) and transcripts (fake feed, fake actor) ----

import { pollChannel } from '../functions/youtube-ingest/feed.ts'
import { sweepChannel } from '../functions/youtube-ingest/pages.ts'
import { type ActorRecord, transcriptBatch } from '../functions/youtube-ingest/transcripts.ts'

const YT_CHANNEL = 'UCtesttesttesttesttest12' // 24 characters: UC + 22
const ytEntry = (id: string, at: string, short = false) => `<entry><yt:videoId>${id}</yt:videoId><title>video ${id}</title>
  <link rel="alternate" href="https://www.youtube.com/${short ? 'shorts/' + id : 'watch?v=' + id}"/><published>${at}</published>
  <media:group><media:description>about ${id}</media:description></media:group></entry>`
const ytFeed = (entries: string[]) => (() =>
  Promise.resolve(new Response(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>테스트 채널</title>${entries.join('')}</feed>`))) as unknown as typeof fetch
const ytId = (n: number) => `vid${String(n).padStart(8, '0')}` // 11 characters
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()

async function withYtChannel(fn: () => Promise<void>) {
  await db.from('youtube_channels').delete().eq('channel_id', YT_CHANNEL)
  const { error } = await db.from('youtube_channels').insert({ channel_id: YT_CHANNEL })
  if (error) throw new Error(error.message)
  try {
    await fn()
  } finally {
    await db.from('youtube_channels').delete().eq('channel_id', YT_CHANNEL) // videos go with it (cascade)
  }
}
// The database requests fn makes (each one is an API log entry in production), as "METHOD /path"
async function dbRequestsOf<T>(fn: () => Promise<T>): Promise<[T, string[]]> {
  const realFetch = globalThis.fetch
  const seen: string[] = []
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.startsWith(URL)) seen.push(`${init?.method ?? 'GET'} ${new globalThis.URL(url).pathname}`)
    return realFetch(input, init)
  }) as typeof fetch
  try {
    return [await fn(), seen]
  } finally {
    globalThis.fetch = realFetch
  }
}
const ytVideos = async () =>
  (await db.from('youtube_videos').select('*').eq('channel_id', YT_CHANNEL).order('published_at', { ascending: false })).data ?? []

Deno.test('pollChannel: the first poll stores the newest 5 (no Shorts), later polls only newer videos', async () => {
  await withYtChannel(async () => {
    const seven = [1, 2, 3, 4, 5, 6, 7].map((n) => ytEntry(ytId(n), hoursAgo(10 - n)))
    const r1 = await pollChannel(db, YT_CHANNEL, ytFeed([...seven, ytEntry(ytId(99), hoursAgo(0.5), true)]))
    assertEquals([r1.ok, r1.new_videos], [true, 5])
    let v = await ytVideos()
    assertEquals(v.map((x) => x.video_id), [7, 6, 5, 4, 3].map(ytId))
    assertEquals([v[0].title, v[0].description, v[0].transcript_status, v[0].transcript], [`video ${ytId(7)}`, `about ${ytId(7)}`, 'pending', null])
    const { data: ch } = await db.from('youtube_channels').select('title, poll_errors, last_polled_at').eq('channel_id', YT_CHANNEL).single()
    assertEquals([ch!.title, ch!.poll_errors, !!ch!.last_polled_at], ['테스트 채널', 0, true])

    // a new upload: only it is stored (1 and 2, older than anything stored, are never filled in)
    const [r2, requests] = await dbRequestsOf(() => pollChannel(db, YT_CHANNEL, ytFeed([ytEntry(ytId(8), hoursAgo(1)), ...seven])))
    assertEquals(r2.new_videos, 1)
    assertEquals(requests, ['POST /rest/v1/rpc/youtube_save_poll']) // one request per poll
    v = await ytVideos()
    assertEquals(v.length, 6)

    // a failing feed is recorded on the channel and counted
    const r3 = await pollChannel(db, YT_CHANNEL, (() => Promise.resolve(new Response('gone', { status: 404 }))) as unknown as typeof fetch)
    assertEquals([r3.ok, r3.error], [false, `feed ${YT_CHANNEL}: HTTP 404`])
    const { data: ch2 } = await db.from('youtube_channels').select('poll_errors, last_error').eq('channel_id', YT_CHANNEL).single()
    assertEquals([ch2!.poll_errors, r3.errors], [1, 1])

    // a second failure counts on; a good poll resets the count
    const r4 = await pollChannel(db, YT_CHANNEL, (() => Promise.resolve(new Response('busy', { status: 503 }))) as unknown as typeof fetch, 0)
    assertEquals([r4.ok, r4.errors], [false, 2])
    const r5 = await pollChannel(db, YT_CHANNEL, ytFeed(seven))
    assertEquals([r5.ok, r5.errors], [true, 0])
    const { data: ch3 } = await db.from('youtube_channels').select('poll_errors, last_error').eq('channel_id', YT_CHANNEL).single()
    assertEquals([ch3!.poll_errors, ch3!.last_error], [0, null])
  })
})

// A fake YouTube for the page sweep: the channel's /videos page lists these videos with their age text
const ytPage = (videos: [id: string, ago: string][]) => (() => {
  const items = videos.map(([id, ago]) => ({
    lockupViewModel: {
      contentId: id,
      contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
      metadata: {
        lockupMetadataViewModel: {
          title: { content: `page ${id}` },
          metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: '3.5만' } }, { text: { content: ago } }] }] } },
        },
      },
    },
  }))
  return Promise.resolve(new Response(`<script>var ytInitialData = ${JSON.stringify({ contents: items })};</script>`))
}) as unknown as typeof fetch

Deno.test('sweepChannel: new videos above the newest stored, with approximate times; the feed\'s poll state is left as it is', async () => {
  await withYtChannel(async () => {
    const seven = [1, 2, 3, 4, 5, 6, 7].map((n) => ytEntry(ytId(n), hoursAgo(10 - n)))
    await pollChannel(db, YT_CHANNEL, ytFeed(seven)) // stores 7..3
    const { data: ok1 } = await db.from('youtube_channels').select('last_ok_at').eq('channel_id', YT_CHANNEL).single()
    assert(ok1!.last_ok_at) // a feed poll sets it
    await pollChannel(db, YT_CHANNEL, (() => Promise.resolve(new Response('busy', { status: 503 }))) as unknown as typeof fetch, 0)

    // the page: 11 (not out yet), 10 and 9 (the same age), then 7 (stored): 8 below it is never looked at
    const r = await sweepChannel(db, YT_CHANNEL, ytPage([
      [ytId(11), '12월 30일 공개'], [ytId(10), '1시간 전'], [ytId(9), '1시간 전'], [ytId(7), '3시간 전'], [ytId(8), '3시간 전'],
    ]))
    assertEquals([r.ok, r.new_videos, r.error], [true, 2, undefined])
    const v = await ytVideos() // newest first: the page's order is kept
    assertEquals(v.slice(0, 3).map((x) => [x.video_id, x.title, x.description, x.transcript_status]), [
      [ytId(10), `page ${ytId(10)}`, '', 'pending'],
      [ytId(9), `page ${ytId(9)}`, '', 'pending'],
      [ytId(7), `video ${ytId(7)}`, `about ${ytId(7)}`, 'pending'],
    ])
    assert(Math.abs(Date.parse(v[0].published_at) - Date.parse(hoursAgo(1))) < 60_000)
    const { data: ch } = await db.from('youtube_channels').select('poll_errors, last_error, last_ok_at').eq('channel_id', YT_CHANNEL).single()
    assertEquals([ch!.poll_errors, !!ch!.last_error], [1, true]) // the feed's failure still counted
    assert(Date.parse(ch!.last_ok_at) > Date.parse(ok1!.last_ok_at))

    // no readable time at all, or no videos (changed, or a consent / bot check page): a failure, nothing stored,
    // last_ok_at unchanged (swept again next hour)
    const r2 = await sweepChannel(db, YT_CHANNEL, ytPage([[ytId(14), '?'], [ytId(10), '?']]))
    assertEquals([r2.ok, r2.new_videos, r2.error], [false, 0, `videos page ${YT_CHANNEL}: no publish times found (page changed)`])
    const r3 = await sweepChannel(db, YT_CHANNEL, (() => Promise.resolve(new Response('<html>Before you continue</html>'))) as unknown as typeof fetch)
    assertEquals([r3.ok, r3.error], [false, `videos page ${YT_CHANNEL}: no page data (page changed, or refused)`])
    assertEquals((await ytVideos()).length, 7)
    const { data: ch2 } = await db.from('youtube_channels').select('last_ok_at').eq('channel_id', YT_CHANNEL).single()
    assertEquals(ch2!.last_ok_at, ch!.last_ok_at)
  })
})

Deno.test('transcriptBatch: transcripts saved; missing ones retried or given up on; a failed call changes nothing', async () => {
  await withYtChannel(async () => {
    const rows = [
      { video_id: ytId(1), published_at: hoursAgo(1) }, // gets a transcript
      { video_id: ytId(2), published_at: hoursAgo(2) }, // none yet: retried
      { video_id: ytId(3), published_at: hoursAgo(72) }, // none, too old: given up
      { video_id: ytId(4), published_at: hoursAgo(3) }, // bad id: failed
      { video_id: ytId(5), published_at: hoursAgo(4), next_attempt_at: hoursAgo(-1) }, // not due yet
    ].map((r) => ({ next_attempt_at: hoursAgo(0.1), ...r, channel_id: YT_CHANNEL, title: r.video_id })) // same keys in every row
    const { error } = await db.from('youtube_videos').insert(rows)
    if (error) throw new Error(error.message)

    // the actor is down: nothing changes, the error is reported
    const down = await transcriptBatch(db, () => Promise.reject(new Error('apify: HTTP 401: invalid token')))
    assertEquals([down.fetched, down.waiting, down.left, down.error], [0, 0, 4, 'transcripts: apify: HTTP 401: invalid token'])
    assertEquals((await ytVideos()).every((v) => v.attempts === 0 && v.transcript_status === 'pending'), true)

    const asked: string[][] = []
    const records: Record<string, ActorRecord> = {
      [ytId(1)]: { success: true, video_id: ytId(1), language: 'ko', is_auto_generated: true, transcript: [{ text: '오늘 시황', start: 0, duration: 2 }, { text: '정리', start: 2, duration: 1 }], metadata: { duration_seconds: 245 } },
      [ytId(2)]: { success: false, video_id: ytId(2), code: 'NO_TRANSCRIPT', error: 'no captions' },
      [ytId(3)]: { success: false, video_id: ytId(3), code: 'NO_TRANSCRIPT', error: 'no captions' },
      [ytId(4)]: { success: false, video_id: ytId(4), code: 'VALIDATION_FAILED', error: 'bad id' },
    }
    const [sum, requests] = await dbRequestsOf(() =>
      transcriptBatch(db, (ids, lang) => {
        asked.push([lang, ...ids])
        return Promise.resolve(ids.map((id) => records[id]))
      })
    )
    assertEquals(asked, [['ko', ytId(1), ytId(2), ytId(4), ytId(3)]]) // newest first, not-due one left out
    // the due videos, then all four outcomes in one request; no count (every due video was taken)
    assertEquals(requests, ['GET /rest/v1/youtube_videos', 'POST /rest/v1/rpc/youtube_save_transcripts'])
    assertEquals([sum.fetched, sum.waiting, sum.none, sum.failed, sum.left, sum.error], [1, 1, 1, 1, 0, undefined])
    const by = Object.fromEntries((await ytVideos()).map((v) => [v.video_id, v]))
    assertEquals([by[ytId(1)].transcript_status, by[ytId(1)].transcript, by[ytId(1)].transcript_auto, by[ytId(1)].duration_seconds], ['ok', '오늘 시황 정리', true, 245])
    assertEquals([by[ytId(2)].transcript_status, by[ytId(2)].attempts, by[ytId(2)].last_error], ['pending', 1, 'NO_TRANSCRIPT: no captions'])
    assert(Date.parse(by[ytId(2)].next_attempt_at) > Date.now() + 10 * 60_000, 'retried later, not right away')
    assertEquals([by[ytId(3)].transcript_status, by[ytId(4)].transcript_status, by[ytId(5)].attempts], ['none', 'failed', 0])
  })
})

Deno.test('transcriptBatch: more due than the limit → the rest counted; a missing duration keeps the stored one', async () => {
  await withYtChannel(async () => {
    const rows = [1, 2, 3].map((n) => ({
      video_id: ytId(n), channel_id: YT_CHANNEL, title: ytId(n), published_at: hoursAgo(n), next_attempt_at: hoursAgo(0.1), duration_seconds: 600,
    }))
    const { error } = await db.from('youtube_videos').insert(rows)
    if (error) throw new Error(error.message)
    const ok = (id: string): ActorRecord => ({ success: true, video_id: id, language: 'ko', transcript: [{ text: '내용', start: 0, duration: 1 }] })
    const [sum, requests] = await dbRequestsOf(() => transcriptBatch(db, (ids) => Promise.resolve(ids.map(ok)), 2))
    assertEquals([sum.fetched, sum.left], [2, 1])
    assertEquals(requests.at(-1), 'HEAD /rest/v1/youtube_videos') // the count, only on this path
    const by = Object.fromEntries((await ytVideos()).map((v) => [v.video_id, v]))
    assertEquals([by[ytId(1)].transcript_status, by[ytId(1)].duration_seconds, by[ytId(1)].attempts, by[ytId(1)].last_error], ['ok', 600, 1, null])
    assert(by[ytId(1)].transcribed_at, 'transcribed_at set')
    assertEquals([by[ytId(3)].transcript_status, by[ytId(3)].attempts], ['pending', 0])
  })
})

// ---- the gate's name lists (gate_lists, migration 20261210000003) ----

Deno.test('gate_lists: the latest day\'s stocks and every US symbol, as the paged reads gave them', async () => {
  const { data, error } = await db.rpc('gate_lists')
  assertEquals(error, null)
  const { data: last } = await db.from('available_dates').select('bas_dd').order('bas_dd', { ascending: false }).limit(1)
  const { data: stocks } = await db.from('prices').select('isu_cd, isu_nm').eq('bas_dd', last![0].bas_dd).order('isu_cd')
  const { data: symbols } = await db.from('us_symbols').select('ticker, name').order('ticker')
  assert(stocks!.length > 0 && symbols!.length > 0, 'seed has stocks and symbols')
  assertEquals(data, { stocks, symbols })
})

// ---- market-ingest-us: mentioned US tickers (us_mentioned_tickers, migration 20261210000002) ----

Deno.test('us_mentioned_tickers: Telegram and X tickers since a time, merged; listed ones marked; past 1,000 uncut', async () => {
  // In 2100, so the seed's and other tests' posts are outside the window
  const ACC = 'xtestustickers'
  const many = Array.from({ length: 1500 }, (_, i) => `ZZ${String(i).padStart(4, '0')}`) // more than PostgREST's 1,000 rows
  await db.from('x_accounts').delete().eq('username', ACC)
  await db.from('telegram_messages').delete().eq('username', 'testchannel_b').gte('msg_id', 9001)
  try {
    let r = await db.from('x_accounts').insert({ username: ACC, active: false })
    if (r.error) throw new Error(r.error.message)
    r = await db.from('telegram_messages').insert([
      { username: 'testchannel_b', msg_id: 9001, ts: '2100-01-02T00:00:00Z', text: 'a', us_tickers: ['NVDA', 'ZZZZ'] },
      { username: 'testchannel_b', msg_id: 9002, ts: '2100-01-03T00:00:00Z', text: 'b', us_tickers: many },
      { username: 'testchannel_b', msg_id: 9003, ts: '2099-12-01T00:00:00Z', text: 'too old', us_tickers: ['MS'] },
    ])
    if (r.error) throw new Error(r.error.message)
    r = await db.from('x_posts').insert({ id: '9100', username: ACC, ts: '2100-01-02T00:00:00Z', url: 'https://x.com/x/status/9100', us_tickers: ['MSFT', 'NVDA'] })
    if (r.error) throw new Error(r.error.message)

    const { data, error } = await db.rpc('us_mentioned_tickers', { p_since: '2100-01-01T00:00:00Z' })
    assertEquals(error, null)
    const got = data as { mentioned: string[]; listed: string[] }
    assertEquals(got.mentioned.length, 1503) // MSFT, NVDA, ZZZZ and the 1,500, each once; MS is too old
    assertEquals(got.mentioned.filter((t) => !t.startsWith('ZZ')), ['MSFT', 'NVDA'])
    assert(got.mentioned.includes('ZZZZ') && got.mentioned.includes('ZZ1499'))
    assertEquals(got.listed, ['MSFT', 'NVDA']) // in the seed's us_symbols

    const none = await db.rpc('us_mentioned_tickers', { p_since: '2200-01-01T00:00:00Z' })
    assertEquals(none.data, { mentioned: [], listed: [] })
  } finally {
    await db.from('telegram_messages').delete().eq('username', 'testchannel_b').gte('msg_id', 9001)
    await db.from('x_accounts').delete().eq('username', ACC) // its posts go with it
  }
})

// ---- X: backfill and polling (fake search) ----

import { alertQuiet, pollAccounts, POLL_LIMIT, type XItem, XquikDown, type XRequest } from '../functions/_shared/x.ts'

const X_ACC = 'xtestaccount'
const xItem = (id: number, minutesAgo: number, over: Partial<XItem> = {}): XItem => ({
  id: '9' + String(id).padStart(18, '0'),
  type: 'tweet',
  text: `post ${id}`,
  createdAt: new Date(Date.now() - minutesAgo * 60_000).toUTCString(),
  author: { id: '42', username: 'XTestAccount', name: 'X Test', description: 'Charts and stats', followers: 1234, isBlueVerified: true },
  ...over,
})

// pollAccounts polls every active account, so other accounts in the local database are switched off meanwhile
async function withXAccount(fn: () => Promise<void>) {
  await db.from('x_accounts').delete().eq('username', X_ACC)
  const { data: others } = await db.from('x_accounts').select('username').eq('active', true)
  const otherNames = (others ?? []).map((a) => a.username)
  if (otherNames.length) await db.from('x_accounts').update({ active: false }).in('username', otherNames)
  const { error } = await db.from('x_accounts').insert({ username: X_ACC })
  if (error) throw new Error(error.message)
  try {
    await fn()
  } finally {
    await db.from('x_accounts').delete().eq('username', X_ACC) // posts go with it
    if (otherNames.length) await db.from('x_accounts').update({ active: true }).in('username', otherNames)
  }
}
const xPosts = async () => (await db.from('x_posts').select('*').eq('username', X_ACC).order('ts', { ascending: false })).data ?? []
const xAccount = async () => (await db.from('x_accounts').select('*').eq('username', X_ACC).single()).data!

Deno.test('pollAccounts: a new account is backfilled; later polls ask from the last poll; a failed run changes nothing', async () => {
  await withXAccount(async () => {
    const asked: XRequest[] = []
    let answer: XItem[] = [xItem(1, 60), xItem(2, 30, { isRetweet: true }), xItem(3, 10, { author: { username: 'someoneelse' } })]
    const source = (req: XRequest) => (asked.push(req), Promise.resolve(answer))

    const s1 = await pollAccounts(db, source)
    assertEquals([asked.length, asked[0].handles, asked[0].limit, asked[0].sinceTime], [1, [X_ACC], 20, undefined])
    assertEquals([s1.new_posts, s1.backfilled.map((b) => [b.account, b.ok, b.posts])], [1, [[X_ACC, true, 1]]])
    let acc = await xAccount()
    assertEquals([acc.name, acc.x_user_id, acc.description, acc.followers, acc.verified, acc.last_error, !!acc.last_polled_at], ['X Test', '42', 'Charts and stats', 1234, true, null, true])
    const polledAt = Date.parse(acc.last_polled_at)

    // next poll: from the last poll, no overlap; a known post's text refreshes, the new one is added
    answer = [xItem(1, 60, { text: 'post 1, edited' }), xItem(4, 1)]
    const s2 = await pollAccounts(db, source)
    assertEquals([asked[1].handles, asked[1].sinceTime!.getTime(), s2.new_posts], [[X_ACC], polledAt, 1])
    assertEquals([asked[1].limit, s2.items, s2.capped], [POLL_LIMIT, 2, undefined]) // well under the cap
    const posts = await xPosts()
    assertEquals(posts.map((p) => p.text), ['post 4', 'post 1, edited'])

    // the next one asks from the second after the newest post, so that post isn't paid for again
    assertEquals(Date.parse((await xAccount()).last_polled_at), Date.parse(posts[0].ts) + 1000)

    // the search fails: the error is reported, the poll time stays (the next run asks from the same point)
    acc = await xAccount()
    const s3 = await pollAccounts(db, () => Promise.reject(new Error('xquik: HTTP 402: out of credits')))
    assertEquals(s3.error, 'x: xquik: HTTP 402: out of credits')
    const after = await xAccount()
    assertEquals([after.poll_errors, after.last_error], [1, 'xquik: HTTP 402: out of credits'])
    assertEquals(after.last_polled_at, acc.last_polled_at) // moving it would skip the posts since the last success
    // Xquik down: the same, plus how many polls in a row have failed (alertWorthy); a 402 isn't counted as down
    const s3b = await pollAccounts(db, () => Promise.reject(new XquikDown('xquik: HTTP 503: busy')))
    assertEquals([s3.down_polls, s3b.down_polls, (await xAccount()).last_polled_at], [undefined, 2, acc.last_polled_at])

    // an empty answer (quiet accounts, or a source that broke quietly): ok, but the next poll asks from the same point
    const s4 = await pollAccounts(db, () => Promise.resolve([]))
    const quiet = await xAccount()
    assertEquals([s4.error, s4.new_posts, s4.items, quiet.poll_errors, quiet.last_error], [undefined, 0, 0, 0, null])
    assertEquals([quiet.last_polled_at, s4.kept_since], [acc.last_polled_at, new Date(Date.parse(acc.last_polled_at)).toISOString()])
  })
})

Deno.test('alertQuiet: a day without a post alerts once a day; a shorter quiet, or posts, does not', async () => {
  const sent: string[] = []
  const send = (t: string) => (sent.push(t), Promise.resolve(true))
  const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()
  assertEquals([await alertQuiet(db, undefined, send), await alertQuiet(db, ago(23), send), sent.length], [false, false, 0])
  assertEquals([await alertQuiet(db, ago(25), send), sent.length], [true, 1])
  const { data, error } = await db.from('ingest_runs').insert({ job: 'x-ingest', started_at: ago(1), ok: true, summary: { quiet_alert: true } }).select('id').single()
  if (error) throw new Error(error.message)
  try {
    assertEquals([await alertQuiet(db, ago(26), send), sent.length], [false, 1])
    await db.from('ingest_runs').update({ started_at: ago(25) }).eq('id', data.id)
    assertEquals([await alertQuiet(db, ago(49), send), sent.length], [true, 2])
  } finally {
    await db.from('ingest_runs').delete().eq('id', data.id)
  }
})

Deno.test('X gate: posts are read with the post they quote, labeled and tagged; an edit or a new event re-gates them', async () => {
  await withXAccount(async () => {
    const at = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()
    const post = (id: string, h: number, text: string, quoted: string | null = null) => ({
      id, username: X_ACC, ts: at(h), text, url: `https://x.com/${X_ACC}/status/${id}`, quoted_text: quoted, media: quoted ? ['https://pbs.twimg.com/x.png'] : [],
    })
    const ins = await db.from('x_posts').insert([post('9100000000000000001', 1, 'This chart says it all', '엔비디아 실적 발표, MS 강세'), post('9100000000000000002', 2, 'gm')])
    if (ins.error) throw new Error(ins.error.message)
    const { client, calls } = fakeClaude((text) => text.includes('gm')
      ? { label: 'noise', companies: [], events: [] }
      : {
        label: 'market',
        companies: [
          { written: '엔비디아', listed_name: 'NVIDIA', market: 'US', id: 'NVDA' },
          { written: 'MS', listed_name: 'Microsoft', market: 'US', id: 'MS' }, // corrected to MSFT by the name check
        ],
        events: [],
      })
    const sum = await gateBatch(db, client, 10, X_POSTS)
    assertEquals([sum.gated, sum.noise, sum.failed, sum.left], [2, 1, 0, 0])
    const quoted = calls.find((c) => c.includes('This chart'))!
    assert(quoted.includes('[quoting another post]') && quoted.includes('엔비디아 실적') && quoted.includes(`@${X_ACC} (X)`), quoted)
    assert(quoted.includes('Has an image'), 'images count as media')
    const get = async (id: string) => (await db.from('x_posts').select('label, us_tickers, gate_version, gated_at').eq('id', id).single()).data!
    const a = await get('9100000000000000001')
    assertEquals([a.label, a.us_tickers, a.gate_version], ['market', ['MSFT', 'NVDA'], GATE_VERSION])
    assertEquals((await get('9100000000000000002')).label, 'noise')

    // a poll that sends the same text keeps the tags; an edit re-gates
    await db.from('x_posts').update({ text: 'gm' }).eq('id', '9100000000000000002')
    assert((await get('9100000000000000002')).gated_at, 'same text: still gated')
    await db.from('x_posts').update({ text: 'gm, and NVDA earnings tonight' }).eq('id', '9100000000000000002')
    assertEquals((await get('9100000000000000002')).gated_at, null)

    // a new event re-gates the X posts in its window too
    await db.from('telegram_events').delete().eq('id', 'x-test-event')
    const ev = await db.from('telegram_events').insert({ id: 'x-test-event', description: 'x', active_from: at(1.5) })
    if (ev.error) throw new Error(ev.error.message)
    try {
      assertEquals((await get('9100000000000000001')).gated_at, null)
    } finally {
      await db.from('telegram_events').delete().eq('id', 'x-test-event')
    }
  })
})

// ---- KIS: a rejected token is replaced (fake work and a fake issuer; nothing calls KIS) ----

import { forgetKisToken, KisError, withKisToken } from '../functions/_shared/kis.ts'

Deno.test('withKisToken: a rejected token is replaced, by a newer stored one or a new one, and the work runs once more', async () => {
  const { data: before } = await db.from('kis_token').select('*').eq('id', 1).maybeSingle()
  const expires_at = new Date(Date.now() + 86400_000).toISOString()
  const store = (access_token: string) => db.from('kis_token').upsert({ id: 1, access_token, expires_at })
  const rejected = () => new KisError('KIS FHKST01010400: HTTP 500 EGW00123 기간이 만료된 token 입니다', 500, 'EGW00123')
  try {
    // KIS rejects the stored token: a new one is issued and the work runs again with it
    forgetKisToken()
    await store('old')
    let used: string[] = []
    let issued = 0
    const issue = () => (issued++, Promise.resolve('fresh'))
    const work = (t: string) => (used.push(t), t === 'old' ? Promise.reject(rejected()) : Promise.resolve('done'))
    assertEquals([await withKisToken(db, work, issue), used, issued], ['done', ['old', 'fresh'], 1])

    // another function renewed it meanwhile: its token is used, none issued
    forgetKisToken()
    await store('old')
    used = []
    issued = 0
    const renewedMeanwhile = async (t: string) => {
      used.push(t)
      if (t !== 'old') return 'done'
      await store('renewed')
      throw rejected()
    }
    assertEquals([await withKisToken(db, renewedMeanwhile, issue), used, issued], ['done', ['old', 'renewed'], 0])

    // any other error is the caller's: no retry, no new token
    forgetKisToken()
    used = []
    const failing = (t: string) => (used.push(t), Promise.reject(new KisError('KIS x: HTTP 500 EGW00201', 500, 'EGW00201')))
    let msg = ''
    await withKisToken(db, failing, issue).catch((e) => (msg = e.message))
    assertEquals([msg, used.length, issued], ['KIS x: HTTP 500 EGW00201', 1, 0])
  } finally {
    forgetKisToken()
    if (before) await db.from('kis_token').upsert(before)
    else await db.from('kis_token').delete().eq('id', 1)
  }
})
