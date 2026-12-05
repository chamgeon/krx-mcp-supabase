// Market indicators into public.market_quotes (one row per symbol, overwritten each run: the current value and the
// previous close; no history), and tracked US stocks / ETFs into public.us_quotes (same, one row per ticker).
//
//   POST /functions/v1/market-ingest?set=live    -> KIS: KRW/USD; plus KOSPI / KOSDAQ during 09:00–15:40 KST
//   POST /functions/v1/market-ingest?set=bonds   -> KIS: 국고채 1/3/5/10/20/30년 yields; ECOS: BOK base rate
//   POST /functions/v1/market-ingest?set=us      -> Yahoo Finance (yahoo-finance2): US indices and Treasury yields
//                                                   (market_quotes), and the US tickers mentioned in Telegram / X
//                                                   posts in the last 90 days plus fixed ETFs (us_quotes); ./us.ts
//   POST /functions/v1/market-ingest?set=global  -> Yahoo Finance: gold and silver futures, Bitcoin (market_quotes)
//
// Called by pg_cron (sql/cron.example.sql): `live` every 5 min 09:00–02:00 KST on weekdays (the Seoul FX session),
// `bonds` at 18:30 KST on weekdays, `us` every 5 min 17:00–09:55 KST on US weekdays
// (pre-market to the end of after-hours), `global` every 10 min every day.
// Protected by the x-ingest-secret header. Each set is recorded as its own job (market-ingest-live / -bonds / -us /
// -global). KIS symbols are fetched one by one, so one failing symbol doesn't stop the others; the run then fails (500)
// and names it, and the alert goes out as for other jobs. Yahoo is one call per 1,000 symbols: a failed call fails the
// run; a stock missing from the answer is only listed (`missing`), an index, yield, metal or coin missing fails it.

import 'jsr:@supabase/functions-js@2.119.0/edge-runtime.d.ts'
import { createClient } from 'npm:@supabase/supabase-js@2.119.0'
import { isTokenRejected, kisGet, withKisToken } from '../_shared/kis.ts'
import { allRows, monitored, refuse } from '../_shared/ops.ts'
import { fetchRetry } from '../_shared/net.ts'
import { BOK_BASE, BONDS, chartDate, FX, inIndexHours, INDICES, type Kind, parseChart, parseEcosBaseRate, parseIndex, type Quote } from './parse.ts'
import YahooFinance from 'jsr:@gadicc/yahoo-finance2@4.0.5'
import { cleanupLooksRight, GLOBAL, marketQuoteOf, MENTION_DAYS, QUOTE_BATCH, toYahoo, trackedTickers, US_INDICES, US_YIELDS, usQuoteOf, type UsQuote } from './us.ts'

const INGEST_SECRET = Deno.env.get('INGEST_SECRET')!
// ECOS's public "sample" key until there's a registered one (12-01: sign-up unavailable). It returns at most 10 rows
// per call, which is all the base rate needs (10 days asked).
const ECOS_KEY = Deno.env.get('ECOS_API_KEY') || 'sample'
const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false } },
)

const ymd = (t: number) => new Date(t + 9 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '')
const todayIso = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10)

const chart = (token: string, div: string, code: string) =>
  kisGet(token, '/uapi/overseas-price/v1/quotations/inquire-daily-chartprice', 'FHKST03030100', {
    FID_COND_MRKT_DIV_CODE: div,
    FID_INPUT_ISCD: code,
    FID_INPUT_DATE_1: ymd(Date.now() - 14 * 86400_000),
    FID_INPUT_DATE_2: ymd(Date.now()),
    FID_PERIOD_DIV_CODE: 'D',
  })
/** The BOK base rate over the last 10 days from ECOS (parse.ts parseEcosBaseRate). Errors never show the key. */
async function ecosBaseRate(): Promise<Quote> {
  const url = `https://ecos.bok.or.kr/api/StatisticSearch/${ECOS_KEY}/json/kr/1/10/722Y001/D/` +
    `${ymd(Date.now() - 9 * 86400_000)}/${ymd(Date.now())}/0101000`
  try {
    const res = await fetchRetry(url, {}, { label: 'ecos.bok.or.kr', retry5xx: true })
    if (!res.ok) throw new Error(`ECOS: HTTP ${res.status}`)
    const body = await res.json()
    // ECOS answers errors and "no data" as 200 with RESULT { CODE, MESSAGE }
    if (body?.RESULT) throw new Error(`ECOS ${body.RESULT.CODE}: ${body.RESULT.MESSAGE}`)
    const q = parseEcosBaseRate(body)
    if (!q) throw new Error('ECOS: no base rate in the last 10 days')
    return q
  } catch (e) {
    throw new Error((e as Error).message.replaceAll(ECOS_KEY, '<key>'))
  }
}

const index = (token: string, code: string) =>
  kisGet(token, '/uapi/domestic-stock/v1/quotations/inquire-index-price', 'FHPUP02100000', {
    FID_COND_MRKT_DIV_CODE: 'U',
    FID_INPUT_ISCD: code,
  })

// Each set is its own job in ingest_runs (market-ingest-live / -bonds / -us): its own hourly alert throttle and its
// own line in the daily report. An unknown set is recorded as market-ingest-<set> and fails (400).
const jobOf = (req: Request) => `market-ingest-${new URL(req.url).searchParams.get('set') ?? 'live'}`.slice(0, 40)

Deno.serve(monitored(jobOf, supabase, async (req) => {
  const denied = refuse(req, INGEST_SECRET)
  if (denied) return denied
  const set = new URL(req.url).searchParams.get('set') ?? 'live'
  if (set === 'us' || set === 'global') {
    try {
      const body = set === 'us' ? await usSet() : await globalSet()
      return Response.json(body, { status: body.error ? 500 : 200 })
    } catch (e) {
      return Response.json({ set, error: (e as Error).message }, { status: 500 })
    }
  }
  if (set !== 'live' && set !== 'bonds') return Response.json({ error: `unknown set: ${set}` }, { status: 400 })

  try {
    // A rejected token is replaced once and the whole set fetched again (_shared/kis.ts withKisToken)
    const { quotes, errors, skipped } = await withKisToken(supabase, (token) => kisSet(set, token))
    if (quotes.length) {
      const fetched_at = new Date().toISOString()
      const { error } = await supabase.from('market_quotes').upsert(quotes.map((q) => ({ ...q, fetched_at })), { onConflict: 'symbol' })
      if (error) throw new Error(`market_quotes: ${error.message}`)
    }
    const body = {
      set,
      stored: quotes.map((q) => `${q.symbol} ${q.price} (${q.value_date})`),
      ...(skipped.length ? { skipped } : {}),
      ...(errors.length ? { error: errors.join('; ') } : {}),
    }
    return Response.json(body, { status: errors.length ? 500 : 200 })
  } catch (e) {
    return Response.json({ set, error: (e as Error).message }, { status: 500 })
  }
}))

/**
 * The KIS sets: `live` (KRW/USD, and KOSPI/KOSDAQ in session on a trading day) or `bonds` (국고채 at 18:30, and the BOK base rate from ECOS). One
 * symbol failing doesn't stop the others; a rejected token does (thrown, so withKisToken can replace it).
 */
async function kisSet(set: string, token: string) {
  const quotes: Quote[] = []
  const errors: string[] = []
  const skipped: string[] = []
  const one = async (symbol: string, fetch: () => Promise<Quote | null>) => {
    try {
      const q = await fetch()
      if (q) quotes.push(q)
      else errors.push(`${symbol}: no value in KIS's answer`)
    } catch (e) {
      if (isTokenRejected(e)) throw e
      errors.push(`${symbol}: ${(e as Error).message}`)
    }
  }
  const chartQuote = (kind: Kind, div: string, unit: Quote['unit']) => (s: typeof FX[number]) =>
    one(s.symbol, async () => parseChart(await chart(token, div, s.code), s, kind, unit))

  if (set === 'live') {
    for (const s of FX) await chartQuote('fx', 'X', 'KRW')(s)
    if (!inIndexHours(new Date())) {
      skipped.push('KOSPI/KOSDAQ: outside 09:00–15:40 KST')
    } else {
      // Is today a trading day? A failed check costs only the indices: the FX quote above is still stored (until
      // 11-30 it threw, and the run kept nothing)
      let day: string | null = null
      try {
        day = chartDate(await chart(token, 'N', 'KOSPI'))
      } catch (e) {
        if (isTokenRejected(e)) throw e
        errors.push(`KOSPI/KOSDAQ: trading-day check failed: ${(e as Error).message}`)
      }
      if (day && day !== todayIso()) skipped.push(`KOSPI/KOSDAQ: not a trading day (latest is ${day})`)
      else if (day) for (const s of INDICES) await one(s.symbol, async () => parseIndex(await index(token, s.code), s, day!))
    }
  } else {
    for (const s of BONDS) await chartQuote('rate', 'I', '%')(s)
    // 18:30 should give today's values; an older one isn't stored as fresh. On a holiday (KOSPI didn't trade today:
    // the live set stored its value date) that's expected; on a trading day KIS hasn't published yet: an error.
    const today = todayIso()
    const stale = quotes.filter((q) => q.value_date !== today)
    if (stale.length) {
      const { data } = await supabase.from('market_quotes').select('value_date').eq('symbol', 'KOSPI').maybeSingle()
      const traded = data?.value_date === today
      for (const q of stale) {
        quotes.splice(quotes.indexOf(q), 1)
        const why = `${q.symbol}: latest value is from ${q.value_date}, not today`
        if (traded) errors.push(why)
        else skipped.push(why)
      }
    }
    // Not KIS, and dated ~2 days back by design, so outside the today check above
    await one(BOK_BASE.symbol, ecosBaseRate)
  }
  return { quotes, errors, skipped }
}

// ---- ?set=us (Yahoo Finance) -------------------------------------------------------------------------------------

/** US tickers in Telegram / X posts of the last MENTION_DAYS days, kept only if listed in us_symbols. */
async function mentionedTickers(): Promise<{ mentioned: Set<string>; listed: Set<string> }> {
  const since = new Date(Date.now() - MENTION_DAYS * 86400_000).toISOString()
  // Paged (1,174 Telegram rows on 11-28) in a unique order: `ts` alone has ties, and a tie across a page boundary can be
  // read twice or skipped between the two requests (a skipped post could drop a ticker, and the cleanup its quote)
  const key = { telegram_messages: ['username', 'msg_id'], x_posts: ['id'] }
  const tagged = async (table: 'telegram_messages' | 'x_posts') =>
    allRows<{ us_tickers: string[] }>((a, b) =>
      key[table].reduce(
        (q, column) => q.order(column),
        supabase.from(table).select('us_tickers').gte('ts', since).neq('us_tickers', '{}').order('ts'),
      ).range(a, b))
  const [tg, x] = await Promise.all([tagged('telegram_messages'), tagged('x_posts')])
  const mentioned = new Set([...tg, ...x].flatMap((r) => r.us_tickers ?? []))
  const listed = new Set<string>()
  const list = [...mentioned]
  for (let i = 0; i < list.length; i += 200) {
    const { data, error } = await supabase.from('us_symbols').select('ticker').in('ticker', list.slice(i, i + 200))
    if (error) throw new Error(`us_symbols: ${error.message}`)
    for (const r of data ?? []) listed.add(r.ticker)
  }
  return { mentioned, listed }
}

async function usSet() {
  const { mentioned, listed } = await mentionedTickers()
  const tracked = trackedTickers(mentioned, listed)
  const marketSpecs = [...US_INDICES.map((s) => ({ s, kind: 'index' as const })), ...US_YIELDS.map((s) => ({ s, kind: 'rate' as const }))]
  const symbols = [...marketSpecs.map((m) => m.s.yahoo), ...tracked.map((t) => toYahoo(t.ticker))]

  const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] })
  // deno-lint-ignore no-explicit-any
  const bySymbol = new Map<string, any>()
  for (let i = 0; i < symbols.length; i += QUOTE_BATCH) {
    // deno-lint-ignore no-explicit-any
    const got = await yf.quote(symbols.slice(i, i + QUOTE_BATCH), {}, { validateResult: false }) as any[]
    for (const q of got ?? []) bySymbol.set(q.symbol, q)
  }

  const errors: string[] = []
  const quotes: Quote[] = []
  for (const { s, kind } of marketSpecs) {
    const q = marketQuoteOf(bySymbol.get(s.yahoo), s, kind)
    if (q) quotes.push(q)
    else errors.push(`${s.symbol} (${s.yahoo}): no value in Yahoo's answer`)
  }
  const stocks: UsQuote[] = []
  const missing: string[] = []
  for (const t of tracked) {
    const q = usQuoteOf(bySymbol.get(toYahoo(t.ticker)), t.ticker, t.because)
    if (q) stocks.push(q)
    else missing.push(t.ticker)
  }

  const fetched_at = new Date().toISOString()
  if (quotes.length) {
    const { error } = await supabase.from('market_quotes').upsert(quotes.map((q) => ({ ...q, fetched_at })), { onConflict: 'symbol' })
    if (error) throw new Error(`market_quotes: ${error.message}`)
  }
  for (let i = 0; i < stocks.length; i += 500) {
    const { error } = await supabase.from('us_quotes').upsert(stocks.slice(i, i + 500).map((q) => ({ ...q, fetched_at })), { onConflict: 'ticker' })
    if (error) throw new Error(`us_quotes: ${error.message}`)
  }
  // Tickers no longer tracked (not mentioned for MENTION_DAYS days) leave the table. A few go each day; a list that
  // shrank at once (us_symbols half-loaded, a failed mention scan) would delete most quotes in one ok run, so then
  // nothing is deleted and the run says why (log 2026-11-30).
  let removed = 0
  let cleanup_skipped: string | undefined
  if (stocks.length) {
    const keep = tracked.map((t) => `"${t.ticker.replace(/"/g, '')}"`).join(',')
    const { data: gone, error: gErr } = await supabase.from('us_quotes').select('ticker').not('ticker', 'in', `(${keep})`)
    if (gErr) throw new Error(`us_quotes cleanup: ${gErr.message}`)
    const { count: have } = await supabase.from('us_quotes').select('ticker', { count: 'exact', head: true })
    const n = gone?.length ?? 0
    if (n && !cleanupLooksRight(n, have ?? 0, mentioned.size, listed.size)) {
      cleanup_skipped = `would remove ${n} of ${have} quotes (${listed.size} of ${mentioned.size} mentioned tickers listed)`
    } else if (n) {
      const { data, error } = await supabase.from('us_quotes').delete().not('ticker', 'in', `(${keep})`).select('ticker')
      if (error) throw new Error(`us_quotes cleanup: ${error.message}`)
      removed = data?.length ?? 0
    }
  }

  return {
    set: 'us',
    market: quotes.map((q) => `${q.symbol} ${q.price} (${q.value_date})`),
    tracked: { mentioned: tracked.filter((t) => t.because === 'mentioned').length, etf: tracked.filter((t) => t.because === 'etf').length, not_listed: mentioned.size - listed.size },
    stored: stocks.length,
    ...(missing.length ? { missing } : {}),
    ...(removed ? { removed } : {}),
    ...(cleanup_skipped ? { cleanup_skipped } : {}),
    ...(errors.length ? { error: errors.join('; ') } : {}),
  }
}

// ---- ?set=global (Yahoo Finance): gold, silver, Bitcoin ------------------------------------------------------------

async function globalSet() {
  const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] })
  // deno-lint-ignore no-explicit-any
  const got = await yf.quote(GLOBAL.map((g) => g.yahoo), {}, { validateResult: false }) as any[]
  const bySymbol = new Map((got ?? []).map((q) => [q.symbol, q]))
  const quotes: Quote[] = []
  const errors: string[] = []
  for (const g of GLOBAL) {
    const q = marketQuoteOf(bySymbol.get(g.yahoo), g, g.kind)
    if (q) quotes.push(q)
    else errors.push(`${g.symbol} (${g.yahoo}): no value in Yahoo's answer`)
  }
  if (quotes.length) {
    const fetched_at = new Date().toISOString()
    const { error } = await supabase.from('market_quotes').upsert(quotes.map((q) => ({ ...q, fetched_at })), { onConflict: 'symbol' })
    if (error) throw new Error(`market_quotes: ${error.message}`)
  }
  return {
    set: 'global',
    stored: quotes.map((q) => `${q.symbol} ${q.price} (${q.value_date})`),
    ...(errors.length ? { error: errors.join('; ') } : {}),
  }
}
