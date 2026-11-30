// Daily data-pipeline report to the operator's Telegram, at 18:00 KST (pg_cron, see sql/cron.example.sql).
// Covers the 24 hours before 18:00: yesterday's 18:00 KIS run through today's runs before 18:00 (today's 18:00 run is
// in tomorrow's report). Built from public.ingest_runs, which every ingest function writes (../_shared/ops.ts).
// No message at 18:00 means this function itself failed, or Telegram did: the next report (and ingest_runs) says so.
//
//   POST /functions/v1/pipeline-report   (x-ingest-secret header) -> sends the report; answers { sent, text }

import 'jsr:@supabase/functions-js@2.119.0/edge-runtime.d.ts'
import { createClient } from 'npm:@supabase/supabase-js@2.119.0'
import { allRows, monitored, refuse, sendTelegram } from '../_shared/ops.ts'
import { buildReport, reportWindowEnd, type Run } from './report.ts'

const KEEP_RUNS_DAYS = 30 // recent failures are what's looked at (90 until 11-30: ~110 MB at ~1,450 runs a day)
// kis-ingest's days in live_prices: the prices view shows KRX's rows for a day once it has them, so older KIS days only
// matter while KRX is late. Kept 10 days, so a KRX outage of a week still has KIS's closes to fall back on.
const KEEP_LIVE_DAYS = 10

const INGEST_SECRET = Deno.env.get('INGEST_SECRET')!
const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false } },
)

// Recorded in ingest_runs like the ingest functions (job pipeline-report, ok = the report was sent), so a report that
// didn't go out shows in the next one, and a failure alerts (../_shared/ops.ts). Until 11-30 it wasn't recorded.
Deno.serve(monitored('pipeline-report', supabase, async (req) => {
  const denied = refuse(req, INGEST_SECRET)
  if (denied) return denied
  const end = reportWindowEnd(new Date())
  const start = new Date(end.getTime() - 86400_000)
  const todayIso = new Date(end.getTime() + 9 * 3600_000).toISOString().slice(0, 10)

  // Cleanups first: they don't touch the window, and a report that fails below no longer stops them
  const cleanup = await Promise.all([
    supabase.from('ingest_runs').delete().lt('started_at', new Date(Date.now() - KEEP_RUNS_DAYS * 86400_000).toISOString()),
    supabase.from('live_prices').delete()
      .lt('bas_dd', new Date(end.getTime() + 9 * 3600_000 - KEEP_LIVE_DAYS * 86400_000).toISOString().slice(0, 10)),
  ])
  const cleanupErrors = cleanup.map((r, i) => r.error ? `${['ingest_runs', 'live_prices'][i]} cleanup: ${r.error.message}` : '').filter(Boolean)

  const newestOf = (table: string, column: string) =>
    supabase.from(table).select(column).not(column, 'is', null).order(column, { ascending: false }).limit(1)
  const [runs, pending, latest, channels, ytPending, ytOldest, tgNew, xNew, ytNew, usNew] = await Promise.all([
    // ~1,400 runs a day since 11-26: paged, as one request stops at 1,000 rows (_shared/ops.ts allRows)
    allRows<Run>((a, b) =>
      supabase.from('ingest_runs').select('job, started_at, ok, summary, error')
        .gte('started_at', start.toISOString()).lt('started_at', end.toISOString())
        .order('started_at').order('id').range(a, b)
    ).then((data) => ({ data, error: null })),
    // available_dates lists a KIS day as provisional only while KRX doesn't have it, so a provisional day before today
    // is one KRX hasn't loaded. Holidays never get KIS rows, so they can't show up here.
    supabase.from('available_dates').select('bas_dd').eq('final', false).lt('bas_dd', todayIso).order('bas_dd'),
    supabase.from('trading_days').select('bas_dd, row_count').order('bas_dd', { ascending: false }).limit(1),
    supabase.from('telegram_channels').select('username, last_error').eq('active', true).gt('poll_errors', 0),
    supabase.from('youtube_videos').select('video_id', { count: 'exact', head: true }).eq('transcript_status', 'pending'),
    supabase.from('youtube_videos').select('published_at').eq('transcript_status', 'pending').order('published_at').limit(1),
    // Each source's newest item: ok runs can store nothing (log 11-30)
    newestOf('telegram_messages', 'ts'),
    newestOf('x_posts', 'ts'),
    newestOf('youtube_videos', 'published_at'),
    newestOf('us_quotes', 'market_time'),
  ])
  for (const r of [runs, pending, latest, channels, ytPending, ytOldest, tgNew, xNew, ytNew, usNew]) {
    if (r.error) throw new Error(r.error.message)
  }
  // deno-lint-ignore no-explicit-any
  const first = (r: { data: any[] | null }, column: string): string | null => r.data?.[0]?.[column] ?? null

  const text = buildReport({
    end,
    runs: (runs.data ?? []) as Run[],
    pendingKrxDays: (pending.data ?? []).map((d) => d.bas_dd),
    krxLatest: latest.data?.[0] ?? null,
    channelErrors: channels.data ?? [],
    youtubePending: { count: ytPending.count ?? 0, oldest: ytOldest.data?.[0]?.published_at ?? null },
    newest: {
      telegram: first(tgNew, 'ts'),
      x: first(xNew, 'ts'),
      youtube: first(ytNew, 'published_at'),
      usQuote: first(usNew, 'market_time'),
    },
  }) + (cleanupErrors.length ? `\n⚠️ ${cleanupErrors.join('; ')}` : '')
  const sent = await sendTelegram(text)
  return Response.json(
    { sent, lines: text.split('\n').length, text, ...(sent ? {} : { error: 'the report could not be sent to Telegram' }) },
    { status: sent ? 200 : 500 },
  )
}))
