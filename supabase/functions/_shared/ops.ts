// Operations: a record of every ingest run (public.ingest_runs) and Telegram messages to the operator; below them,
// what every run uses: the secret check, reading every row of a query, the run's time budget, and when a polled
// source counts as failing (merged in from rows.ts, deadline.ts and sources.ts on 2026-11-30).
//
// Each ingest function wraps its handler in monitored(): the run is recorded with its outcome, and a failed run sends
// an immediate Telegram alert, at most one per job per hour, so a broken key doesn't send one every 5 minutes. The
// daily report (pipeline-report) reads the same table.
//
// A run that hits the Edge Function time limit (150 s on the free plan) is stopped mid-way and never gets to record
// itself, so the row is written when the run starts (ok = null: running) and completed at the end. A row still
// running KILLED_AFTER_MS after it started was stopped: the next monitored run of any job (telegram-ingest runs every
// 5 minutes) marks it failed and alerts. A handler can save its progress into the running row (run.progress), so a
// stopped run shows how far it got.
//
// Secrets (supabase secrets set ...): TELEGRAM_BOT_TOKEN (from @BotFather) and TELEGRAM_CHAT_ID (the operator's chat
// with the bot). Without them nothing is sent; the message is logged instead.

import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.119.0'
import { readableError } from './net.ts'

const ALERT_EVERY_MS = 3600_000
// The free plan's Edge Function wall-clock limit is 150 s (pg_net's timeout in sql/cron.example.sql is the same); a
// row still running after this was stopped
export const KILLED_AFTER_MS = 180_000
export const KILLED_ERROR =
  'stopped before it finished: no answer within the 150 s Edge Function limit, so the run never recorded its outcome'

/** Sends a plain-text message to the operator. Returns false (and logs why) when it couldn't. */
export async function sendTelegram(text: string): Promise<boolean> {
  const token = Deno.env.get('TELEGRAM_BOT_TOKEN')
  const chat = Deno.env.get('TELEGRAM_CHAT_ID')
  if (!token || !chat) {
    console.warn('telegram: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set, so not sent:\n' + text)
    return false
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
    })
    if (res.ok) return true
    console.error('telegram: sendMessage failed:', res.status, (await res.text()).slice(0, 200))
  } catch (e) {
    console.error('telegram: sendMessage failed:', (e as Error).message)
  }
  return false
}

/** Why a run failed, from the function's JSON answer (each ingest function reports errors its own way). */
export function errorOf(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  if (typeof b.error === 'string') return b.error // kis-ingest: { error }
  const out: string[] = []
  if (Array.isArray(b.results)) {
    // telegram-ingest: a poll that stopped early (Telegram unreachable, the deadline) first: { poll_stopped }
    if (typeof b.poll_stopped === 'string') out.push(b.poll_stopped)
    // and its per-channel results: { results: [{ channel, ok, error }] }
    for (const r of b.results as { channel?: string; ok?: boolean; error?: string }[]) {
      if (r?.ok === false) out.push(`${r.channel ?? '?'}: ${r.error ?? 'failed'}`)
    }
    // and its gate step, when every call failed: { gate: { error } }
    const gate = b.gate as { error?: unknown } | undefined
    if (typeof gate?.error === 'string') out.push(gate.error)
    // youtube-ingest: same per-channel results, and its transcript step: { transcripts: { error } }
    const transcripts = b.transcripts as { error?: unknown } | undefined
    if (typeof transcripts?.error === 'string') out.push(transcripts.error)
  } else if (b.results && typeof b.results === 'object') {
    // krx-ingest: { results: { "20261117": 2789 | "error: …" } }
    for (const [day, r] of Object.entries(b.results)) {
      if (typeof r === 'string') out.push(`${day}: ${r.replace(/^error: /, '')}`)
    }
  }
  return out.length ? out.join('; ') : null
}

/** The answer as stored: Telegram's per-channel results are cut to the failed channels. */
export function summaryOf(body: unknown): unknown {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { results?: unknown }).results)) return body ?? null
  const b = body as { results: { ok?: boolean }[] }
  return { ...b, results: b.results.filter((r) => r?.ok === false) }
}

/** "11-17 09:05" in KST */
export function kstTime(d: Date): string {
  return new Date(d.getTime() + 9 * 3600_000).toISOString().slice(5, 16).replace('T', ' ')
}

/** Given to a monitored handler. progress(): merges fields into the running row's summary ({ progress: … }). */
export type RunContext = { progress(fields: Record<string, unknown>): Promise<void> }
type Handler = (req: Request) => Promise<Response>
type MonitoredHandler = (req: Request, run: RunContext) => Promise<Response>
type MonitorOptions = {
  // Whether a failed run sends the hourly-throttled alert (default: always). telegram-ingest alerts about channel
  // changes itself and uses this only for failures of the whole run.
  alertOn?: (body: unknown) => boolean
}

// pg_cron calls each function with this header (sql/cron.example.sql)
export const SECRET_HEADER = 'x-ingest-secret'
export const WRONG_SECRET = `wrong ${SECRET_HEADER}: the caller (pg_cron's command) and the function (INGEST_SECRET) ` +
  'have different secrets, so every scheduled run is refused'

/** null when the request carries the ingest secret, else the 401 to answer with. */
export function refuse(req: Request, secret: string | undefined): Response | null {
  return secret && req.headers.get(SECRET_HEADER) === secret ? null : new Response('unauthorized', { status: 401 })
}

/**
 * Wraps an ingest function's handler: records the run in ingest_runs (a running row at the start, completed at the
 * end) and alerts on failure; first it marks runs that were stopped before finishing (sweepKilled). A 401 without the
 * secret header (the URL is public: anyone's request) isn't a run, and its row is removed; a 401 with a wrong one is
 * almost surely our own cron after a secret change, so it is a failed run and alerts (until 11-30 it was removed
 * too, and a secret mismatch would have stopped a job without a word). Recording never changes the answer, and a recording
 * failure is only logged; if the running row couldn't be written, the outcome is inserted at the end instead.
 */
export function monitored(
  job: string | ((req: Request) => string), // a function: the job name depends on the request (market-ingest's ?set=)
  supabase: SupabaseClient,
  handler: MonitoredHandler,
  opts: MonitorOptions = {},
): Handler {
  const jobOf = typeof job === 'function' ? job : () => job
  return async (req) => {
    const job = jobOf(req)
    const startedAt = new Date()
    const t0 = performance.now()
    const [id] = await Promise.all([
      startRun(supabase, job, startedAt),
      sweepKilled(supabase).catch((e) => console.error('ingest_runs: sweep failed:', (e as Error).message)),
    ])
    const saved: Record<string, unknown> = {}
    const run: RunContext = {
      async progress(fields) {
        Object.assign(saved, fields)
        if (id == null) return
        const { error } = await supabase.from('ingest_runs').update({ summary: { progress: saved } }).eq('id', id)
        if (error) console.error('ingest_runs: could not save progress:', error.message)
      },
    }
    let res: Response
    try {
      res = await handler(req, run)
    } catch (e) {
      res = Response.json({ error: (e as Error).message }, { status: 500 })
    }
    let recorded = res
    if (res.status === 401) {
      if (!req.headers.has(SECRET_HEADER)) {
        if (id != null) await supabase.from('ingest_runs').delete().eq('id', id)
        return res
      }
      recorded = Response.json({ error: WRONG_SECRET }, { status: 401 })
    }
    try {
      await record(supabase, job, id, startedAt, Math.round(performance.now() - t0), recorded, opts)
    } catch (e) {
      console.error('ingest_runs: could not record the run:', (e as Error).message)
    }
    return res
  }
}

/** The running row (ok = null), or null if it couldn't be written. */
async function startRun(supabase: SupabaseClient, job: string, startedAt: Date): Promise<number | null> {
  const { data, error } = await supabase.from('ingest_runs')
    .insert({ job, started_at: startedAt.toISOString(), ok: null }).select('id').single()
  if (error) {
    console.error('ingest_runs: could not record the start:', error.message)
    return null
  }
  return data.id
}

/** Whether `job` sent a failure alert within the last hour (the hourly throttle). */
async function alertedRecently(supabase: SupabaseClient, job: string): Promise<boolean> {
  const { data } = await supabase.from('ingest_runs').select('id').eq('job', job).eq('alerted', true)
    .gte('started_at', new Date(Date.now() - ALERT_EVERY_MS).toISOString()).limit(1)
  return !!data?.length
}

/**
 * Marks runs still running KILLED_AFTER_MS after they started as failed (they were stopped at the time limit), and
 * alerts for each, within the per-job hourly throttle. The update only takes rows still running, so when two
 * functions sweep at once each stopped run is marked, and alerted, once. Returns how many it marked.
 */
export async function sweepKilled(supabase: SupabaseClient): Promise<number> {
  const cutoff = new Date(Date.now() - KILLED_AFTER_MS).toISOString()
  const { data, error } = await supabase.from('ingest_runs')
    .update({ ok: false, error: KILLED_ERROR })
    .is('ok', null).lt('started_at', cutoff)
    .select('id, job, started_at, summary')
  if (error) throw new Error(error.message)
  for (const r of data ?? []) {
    if (await alertedRecently(supabase, r.job)) continue
    const progress = r.summary?.progress
    const sent = await sendTelegram(
      `❌ ${r.job} was stopped before it finished (started ${kstTime(new Date(r.started_at))} KST): no answer within ` +
        'the 150 s Edge Function limit.' +
        (progress ? `\nLast progress: ${JSON.stringify(progress).slice(0, 500)}` : '') +
        '\n\nFurther failures of this job within an hour are recorded without another alert.',
    )
    if (sent) await supabase.from('ingest_runs').update({ alerted: true }).eq('id', r.id)
  }
  return data?.length ?? 0
}

async function record(
  supabase: SupabaseClient,
  job: string,
  id: number | null,
  startedAt: Date,
  ms: number,
  res: Response,
  opts: MonitorOptions,
) {
  const body = await res.clone().json().catch(() => null)
  const error = res.ok ? null : readableError(errorOf(body) ?? `HTTP ${res.status}`)
  let alerted = false
  if (!res.ok && (opts.alertOn?.(body) ?? true) && !(await alertedRecently(supabase, job))) {
    alerted = await sendTelegram(
      `❌ ${job} failed (${kstTime(startedAt)} KST, HTTP ${res.status})\n${error!.slice(0, 600)}\n\n` +
        'Further failures of this job within an hour are recorded without another alert.',
    )
  }
  const outcome = {
    ms,
    ok: res.ok,
    status: res.status,
    summary: summaryOf(body),
    error: error?.slice(0, 1000) ?? null,
    alerted,
  }
  const { error: saveError } = id != null
    ? await supabase.from('ingest_runs').update(outcome).eq('id', id)
    : await supabase.from('ingest_runs').insert({ job, started_at: startedAt.toISOString(), ...outcome })
  if (saveError) throw new Error(saveError.message)
}

// ---- Reading every row ----------------------------------------------------------------------------------------------
//
// PostgREST answers at most 1,000 rows (Supabase's max_rows), whatever `.limit()` asks
// for, and says nothing when it cuts: a query that may pass 1,000 rows has to page. (The 18:00 report read
// ingest_runs with .limit(5000) and lost every run after the 1,000th, log 2026-11-28.)

export const PAGE_ROWS = 1000

type Page<T> = (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>

/** Every row of a query, PAGE_ROWS at a time. `page(from, to)` is the query with `.range(from, to)` and a stable order. */
export async function allRows<T>(page: Page<T>): Promise<T[]> {
  const out: T[] = []
  for (let from = 0; ; from += PAGE_ROWS) {
    const { data, error } = await page(from, from + PAGE_ROWS - 1)
    if (error) throw new Error(error.message)
    out.push(...(data ?? []))
    if ((data ?? []).length < PAGE_ROWS) return out
  }
}

// ---- A run's time budget --------------------------------------------------------------------------------------------
//
// An Edge Function is stopped 150 s after it started (log 2026-11-21: a stopped run records
// nothing itself; sweepKilled above marks it later), so each step that can take long (a slow upstream, an Apify run of
// up to 110 s) asks first whether there is time left, and work it skips is done by the next run, 5 minutes later.

export const RUN_LIMIT_MS = 150_000

export type Deadline = { at: number; passed: () => boolean; left: () => number; elapsed: () => number }

/** A deadline `ms` after `start` (default: now). */
export function deadline(ms: number, start = Date.now()): Deadline {
  const at = start + ms
  return {
    at,
    passed: () => Date.now() >= at,
    left: () => Math.max(0, at - Date.now()),
    elapsed: () => Date.now() - start,
  }
}

// ---- When a polled source is failing --------------------------------------------------------------------------------
//
// When a polled source (a Telegram channel, a YouTube channel) counts as failing. Its row keeps `poll_errors` (bad
// polls in a row, 0 after a good one) and `last_polled_at`. Shared so the rule is the same everywhere: one upstream
// hiccup isn't a failing source (log 2026-11-27: YouTube's feed 503s), and a dead one isn't polled every 5 minutes.

// Failing after this many bad polls in a row: polled at most once per FAILING_RETRY_MS, and its failures alert
export const FAILING_AFTER = 3
export const FAILING_RETRY_MS = 3600_000

export type PollState = { poll_errors: number; last_polled_at: string | null }

export const isFailing = (s: PollState) => s.poll_errors >= FAILING_AFTER

/** Whether a source is polled this run: always unless it is failing, and then once an hour. */
export function isDue(s: PollState, now = Date.now()): boolean {
  return !isFailing(s) || !s.last_polled_at || now - Date.parse(s.last_polled_at) > FAILING_RETRY_MS
}
