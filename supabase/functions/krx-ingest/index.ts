// Pulls KOSPI + KOSDAQ 일별매매정보 from the KRX Open API and stores it in public.daily_prices.
//
// Called by pg_cron (see sql/cron.sql). Protected by the x-ingest-secret header.
// kis-ingest's rows for the same day stay in live_prices (the prices view shows KRX's once it has the day; pipeline-report
// deletes old live_prices days).
//
//   POST /functions/v1/krx-ingest                         -> any weekday of the last 7 days (not today) not yet from KRX
//   POST /functions/v1/krx-ingest?date=20261008           -> (re)load one day
//   POST /functions/v1/krx-ingest?from=20260901&to=20261010 -> backfill a range (weekdays only)
//
// Days are loaded two at a time, newest first, and none starts after 110 s: the rest are listed as `deferred` (for a
// range, call again from there).
//
// KOSPI and KOSDAQ are fetched in parallel. The cron job calls this function with `x-region: ap-northeast-2`
// (sql/cron.example.sql), so it runs in Seoul next to KRX: a day's two answers are large, and from Mumbai a loading run
// took 126 s (11-18), most of it the KRX calls. The answer carries `timings` per day (each KRX call's time, size and
// rows, the upsert) and `ran_in`; the same goes into the running ingest_runs row
// after each day (run.progress), so a run stopped at the 150 s limit shows how far it got.

import 'jsr:@supabase/functions-js@2.119.0/edge-runtime.d.ts'
import { createClient } from 'npm:@supabase/supabase-js@2.119.0'
import { krxDayProblems, krxItems, parseKrxRows, type PriceRow, toIsoDate } from './parse.ts'
import { deadline, monitored, refuse, type RunContext } from '../_shared/ops.ts'
import { fullDays } from '../_shared/validate.ts'
import { defaultTargets, writeDay } from './write.ts'

const KRX_BASE = 'https://data-dbg.krx.co.kr/svc/apis/sto'
const MARKETS = [
  { market: 'KOSPI', path: 'stk_bydd_trd' }, // 유가증권 일별매매정보
  { market: 'KOSDAQ', path: 'ksq_bydd_trd' }, // 코스닥 일별매매정보
] as const

const HERE_REGION = Deno.env.get('SB_REGION') || null // set by Supabase; unset locally
const KRX_API_KEY = Deno.env.get('KRX_API_KEY')!
const INGEST_SECRET = Deno.env.get('INGEST_SECRET')!
const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false } },
)

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, '')
}
function parseYmd(s: string): Date {
  return new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)))
}
function isWeekend(d: Date): boolean {
  const w = d.getUTCDay()
  return w === 0 || w === 6
}
// "Today" in Korea, as a UTC-midnight Date
function todayKst(): Date {
  const kst = new Date(Date.now() + 9 * 3600 * 1000)
  return new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()))
}

// Where a day's time went (ms); `krx` has one entry per market call
type KrxCall = { market: string; ms: number; kb: number; rows: number }
type DayTimings = { krx: KrxCall[]; krx_wall_ms?: number; upsert_ms?: number }

const since = (t0: number) => Math.round(performance.now() - t0)

async function fetchMarket(path: string, basDd: string, calls: KrxCall[], market: string): Promise<Record<string, string>[]> {
  const t0 = performance.now()
  const res = await fetch(`${KRX_BASE}/${path}?basDd=${basDd}`, {
    headers: { AUTH_KEY: KRX_API_KEY },
  })
  if (res.status === 429) throw new Error('KRX daily call limit reached (429)')
  const text = await res.text()
  if (!res.ok) throw new Error(`KRX ${path} ${basDd}: HTTP ${res.status} ${text.slice(0, 300)}`)
  const items = krxItems(JSON.parse(text))
  calls.push({ market, ms: since(t0), kb: Math.round(text.length / 1024), rows: items.length })
  return items
}

async function ingestDay(basDd: string, t: DayTimings): Promise<number> {
  // The two markets are independent: fetched in parallel
  const w0 = performance.now()
  const [kospi, kosdaq]: PriceRow[][] = await Promise.all(
    MARKETS.map(async ({ market, path }) => parseKrxRows(await fetchMarket(path, basDd, t.krx, market), market, basDd)),
  )
  t.krx_wall_ms = since(w0)
  // Refuse data that looks wrong (a renamed field, missing rows) before writing anything: the stored day and the KIS
  // stays as it is, and the run fails with the reason
  const problems = krxDayProblems(kospi, kosdaq, await previousDayCount(toIsoDate(basDd)))
  if (problems.length) throw new Error(`refused ${basDd}: ${problems.join('; ')}`)
  const rows = [...kospi, ...kosdaq]
  // Empty = holiday, or KRX hasn't published that day yet
  if (!rows.length) return 0
  const t0 = performance.now()
  await writeDay(supabase, toIsoDate(basDd), rows)
  t.upsert_ms = since(t0)
  return rows.length
}

// Stock count of the latest KRX day before `dayIso` (null when there is none, e.g. the first load)
async function previousDayCount(dayIso: string): Promise<number | null> {
  const { data, error } = await supabase
    .from('available_dates')
    .select('row_count')
    .eq('final', true)
    .lt('bas_dd', dayIso)
    .order('bas_dd', { ascending: false })
    .limit(1)
  if (error) throw new Error(error.message)
  return data?.[0]?.row_count ?? null
}

// The days from fromIso to toIso: `complete` ones (KRX's, not far short of their neighbours' stock count: a day written
// in part is fetched again, fullDays in _shared/validate.ts; the baseline looks a week further back), every `known`
// one (KRX's or KIS's), and the latest KRX day (YYYYMMDD each)
async function recentDays(fromIso: string, toIso: string) {
  const baseline = new Date(Date.parse(fromIso) - 7 * 86400000).toISOString().slice(0, 10)
  const { data, error } = await supabase
    .from('available_dates')
    .select('bas_dd, row_count, final')
    .gte('bas_dd', baseline)
    .lte('bas_dd', toIso)
  if (error) throw new Error(error.message)
  const ymdOf = (iso: string) => String(iso).replace(/-/g, '')
  const finals = (data ?? []).filter((d) => d.final)
  return {
    complete: new Set(fullDays(finals).filter((d) => d.bas_dd >= fromIso).map((d) => ymdOf(d.bas_dd))),
    known: new Set((data ?? []).map((d) => ymdOf(d.bas_dd))),
    latestFinal: finals.map((d) => ymdOf(d.bas_dd)).sort().pop() ?? null,
  }
}

// Every run is recorded in ingest_runs, and a failure alerts the operator on Telegram (../_shared/ops.ts)
const DAYS_AT_ONCE = 2
const START_BY_MS = 110_000

Deno.serve(monitored('krx-ingest', supabase, async (req, run: RunContext) => {
  const runStart = Date.now()
  const denied = refuse(req, INGEST_SECRET)
  if (denied) return denied

  const url = new URL(req.url)
  const date = url.searchParams.get('date')
  const from = url.searchParams.get('from')
  const to = url.searchParams.get('to')

  let targets: string[] = []
  if (date) {
    targets = [date]
  } else if (from && to) {
    for (let d = parseYmd(from); d <= parseYmd(to); d = new Date(d.getTime() + 86400000)) {
      if (!isWeekend(d)) targets.push(ymd(d))
    }
  } else {
    // Default: the weekdays of the last 7 days without complete KRX data yet, newest first. Not today: KRX publishes a
    // day the next morning (~08:00), so a morning run never finds today, and asking took 20–35 s of the 08:00 runs
    // (until 11-30). A weekday is skipped as a holiday when nothing has it (no KIS snapshot either) and KRX already
    // published a later day: two sources agree, so one wrong answer can't make a trading day be skipped for good.
    const today = todayKst()
    const start = new Date(today.getTime() - 7 * 86400000)
    targets = defaultTargets(today, await recentDays(toIsoDate(ymd(start)), toIsoDate(ymd(today))))
  }

  const results: Record<string, number | string> = {}
  const timings: { ran_in: string | null; days: Record<string, DayTimings> } = { ran_in: HERE_REGION, days: {} }
  // DAYS_AT_ONCE days at a time (a call takes 10–40 s, one after another 4–5 days passed the 150 s limit), and none
  // starts after START_BY_MS: the rest are the next run's, 30 minutes later
  const startBy = deadline(START_BY_MS, runStart)
  let next = 0
  let stop = false
  const worker = async () => {
    while (!stop && next < targets.length && !startBy.passed()) {
      const t = targets[next++]
      const dt: DayTimings = { krx: [] }
      timings.days[t] = dt
      try {
        results[t] = await ingestDay(t, dt)
      } catch (e) {
        results[t] = `error: ${(e as Error).message}`
        if (String(e).includes('429')) stop = true // KRX's daily limit: the other days would fail the same way
      }
      await run.progress({ done: Object.keys(results).length, of: targets.length, timings })
    }
  }
  await Promise.all(Array.from({ length: Math.min(DAYS_AT_ONCE, targets.length) }, worker))
  const deferred = targets.filter((t) => !(t in results))

  // Non-2xx when any day failed, so the failure shows up in the function logs and net._http_response
  // instead of hiding behind a 200 (a 401 from an expired KRX key went unnoticed for two weeks this way).
  const failed = Object.values(results).some((r) => typeof r === 'string')
  return Response.json({ targets, results, ...(deferred.length ? { deferred } : {}), timings }, { status: failed ? 500 : 200 })
}))
