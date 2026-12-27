// Builds the daily pipeline report (sent at 18:00 KST) from the ingest runs of the last 24 hours. Pure: index.ts
// fetches the data and sends the text.

import { GATE_PRICE } from '../_shared/gate.ts'
import { kstTime } from '../_shared/ops.ts'

export type Run = {
  job: string
  started_at: string
  ok: boolean | null // null: still running (or stopped and not yet marked; ops.ts sweepKilled marks it within minutes)
  // the function's answer: kis-ingest { date, rows, as_of } | { date, skipped }; krx-ingest { results };
  // telegram-ingest { polled, new_posts, gate?: { gated, noise, failed, left, tokens: { input, output } } | { error } };
  // market-ingest-us { stored, ... }; youtube-ingest { polled, feed_failed, new_videos, transcripts: { fetched, waiting,
  // none, failed, left } }; youtube-pages { unresolved, swept, resolved, pages, new_videos }
  // deno-lint-ignore no-explicit-any
  summary: any
  error: string | null
}

export type ReportInput = {
  end: Date // the end of the window: 18:00 KST today. The window is the 24 hours before it.
  runs: Run[] // ingest_runs started in the window
  pendingKrxDays: string[] // days before today with only KIS data: KRX hasn't loaded them (YYYY-MM-DD)
  krxLatest: { bas_dd: string; row_count: number } | null // latest official day
  channelErrors: { username: string; last_error: string | null }[] // active channels currently failing
  // youtube_videos still waiting for a transcript now, and the oldest one's upload time (null when none)
  youtubePending?: { count: number; oldest: string | null }
  // The newest item each source has stored (ISO times, null when none): a run can be ok while nothing new arrives
  newest?: Newest
}

export type Newest = {
  telegram?: string | null // telegram_messages.ts, active channels
  x?: string | null // x_posts.ts
  youtube?: string | null // youtube_videos.published_at
  usQuote?: string | null // us_quotes.market_time: when the newest US price traded
}


const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const n = (x: number) => x.toLocaleString('en-US')
const count = (x: number, one: string, many: string) => `${n(x)} ${x === 1 ? one : many}`

const M = (x: number) => (x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : `${Math.round(x / 1e3)}K`)
const H = 3600_000
const ago = (end: Date, iso: string | null | undefined) => (iso ? end.getTime() - Date.parse(iso) : Infinity)

/**
 * How many runs each job's pg_cron schedule (sql/cron.example.sql, in UTC) starts in the window: the 24 hours to
 * 09:00 UTC on the report's day. `dow`: that day's weekday (the same in UTC and KST at 09:00 UTC). A job missing
 * here isn't checked (kis-ingest: its own line counts snapshots; its cron runs every 5 min but the SQL only calls in
 * session). Update with the schedules.
 */
export function expectedRuns(dow: number): Record<string, number> {
  const weekday = dow >= 1 && dow <= 5
  const prevWeekday = dow >= 2 && dow <= 6 // yesterday was Mon–Fri
  return {
    'krx-ingest': 6, // 0,30 23,0-1 * * *: 08:00–10:30 KST
    'market-ingest-bonds': prevWeekday ? 1 : 0, // 30 9 * * 1-5: yesterday 09:30 UTC
    'market-ingest-global': 144, // 7-57/10 * * * *
    'market-ingest-live': (prevWeekday ? 96 : 0) + (weekday ? 108 : 0), // 1-59/5 0-16 * * 1-5: yesterday 09–16, today 00–08
    // 3-58/5 8-23 * * 1-5: yesterday 09–23, today 08; and -late, 3-58/5 0 * * 2-6: today 00
    'market-ingest-us': (prevWeekday ? 192 : 0) + (weekday ? 12 : 0),
    'pipeline-report': 1, // 0 9 * * *: yesterday's report (ok = it was sent)
    'telegram-ingest': 288, // */5 * * * *
    'x-ingest': 288, // 4-59/5 * * * *
    'youtube-ingest': 288, // 2-57/5 * * * *
    'youtube-pages': 24, // 0 * * * *
  }
}
// Below this share of its scheduled runs succeeding, a job is flagged (⚠️; ❌ below half)
export const ON_SCHEDULE = 0.9
// Jobs that run all day: their newest successful run should be at most this old at the end of the window
const LAST_OK_WITHIN: Record<string, number> = {
  'telegram-ingest': 0.5 * H,
  'x-ingest': 0.5 * H,
  'youtube-ingest': 0.5 * H,
  'market-ingest-global': 1 * H,
}

/**
 * Runs against the schedule: catches a job that stopped being called (cron, deploy, secret), or that fails most of
 * the time, which the per-source lines can't (one good run makes them ✅). Until 11-30 nothing compared the two.
 */
export function scheduleReport(runs: Run[], end: Date, dow: number): string {
  const problems: string[] = []
  let worst = 1, okAll = 0, expectedAll = 0
  for (const [job, expected] of Object.entries(expectedRuns(dow))) {
    if (!expected) continue
    const good = runs.filter((r) => r.job === job && r.ok && !r.summary?.gate_only)
    const share = good.length / expected
    expectedAll += expected
    okAll += Math.min(good.length, expected)
    const why: string[] = []
    if (share < ON_SCHEDULE) {
      why.push(`${n(good.length)} of ${n(expected)} ok`)
      worst = Math.min(worst, share)
    }
    const within = LAST_OK_WITHIN[job]
    const last = good.reduce<string | null>((a, r) => (!a || r.started_at > a ? r.started_at : a), null)
    if (within && ago(end, last) > within) {
      why.push(last ? `last ok ${kstTime(new Date(last))}` : 'none ok')
      worst = Math.min(worst, 0.5)
    }
    if (why.length) problems.push(`${job} ${why.join(', ')}`)
  }
  if (!problems.length) return `✅ Schedule: ${n(okAll)} of ${n(expectedAll)} scheduled runs ok`
  return `${worst < 0.5 ? '❌' : '⚠️'} Schedule: ${problems.join('; ')}`
}

/**
 * x-ingest over the window: polls, new posts, accounts, and when the newest stored post was written. An ok run with
 * an empty answer looks like a quiet hour, so a whole day without a new post is flagged (the actor may be broken).
 */
export function xReport(runs: Run[], end: Date, newest?: string | null): string {
  const all = runs.filter((r) => r.job === 'x-ingest')
  const good = all.filter((r) => r.ok)
  if (!all.length) return "❌ X: x-ingest didn't run"
  if (!good.length) return `❌ X: no successful run (${count(all.length, 'failed run', 'failed runs')})`
  const posts = good.reduce((s, r) => s + (Number(r.summary?.new_posts) || 0), 0)
  const accounts = Number(good[good.length - 1].summary?.accounts) || 0
  const quiet = ago(end, newest) > X_QUIET_MS
  // An account whose answer hit the cap may have lost the oldest posts of a long gap (_shared/x.ts POLL_PER_ACCOUNT)
  const capped = [...new Set(good.flatMap((r) => (Array.isArray(r.summary?.capped) ? r.summary.capped : [])))].sort()
  const problems = [
    quiet ? `none in ${X_QUIET_MS / H} h: is the actor returning posts?` : '',
    capped.length ? `${capped.join(', ')} hit the per-run cap: older posts in the gap may be missing` : '',
  ].filter(Boolean)
  return `${problems.length ? '⚠️' : '✅'} X: ${count(good.length, 'poll', 'polls')}, ${count(posts, 'new post', 'new posts')} from ` +
    `${count(accounts, 'account', 'accounts')}${newest ? `, newest ${kstTime(new Date(newest))}` : ''}` +
    (problems.length ? ` (${problems.join('; ')})` : '')
}
// No new item for this long is flagged (each source posts several times a day; X's 5 accounts were quiet on 11-27 for
// ~6 h, Telegram's 9 channels never more than ~2 h, YouTube's 4 channels upload ~6 videos a day)
export const X_QUIET_MS = 24 * H
export const TELEGRAM_QUIET_MS = 6 * H
export const YOUTUBE_QUIET_MS = 72 * H
// The newest US price should be from the last session's close (~20:00–21:00 UTC, the report is 12–13 h later)
export const US_QUOTE_STALE_MS = 16 * H

/**
 * youtube-ingest over the window: polls, new videos, transcripts fetched; videos given up on (no transcript 48 h after
 * upload) or failed; and how many wait for captions now (a live stream's take hours). ✅ normally, ⚠️ with any given
 * up or failed, ❌ when it didn't run or never succeeded (its failures are also in the failed-runs list).
 */
export function youtubeReport(runs: Run[], pending?: { count: number; oldest: string | null }, end?: Date, newest?: string | null): string {
  const all = runs.filter((r) => r.job === 'youtube-ingest')
  const good = all.filter((r) => r.ok)
  if (!all.length) return "❌ YouTube: youtube-ingest didn't run"
  if (!good.length) return `❌ YouTube: no successful run (${count(all.length, 'failed run', 'failed runs')})`
  const sum = (f: (r: Run) => unknown) => good.reduce((s, r) => s + (Number(f(r)) || 0), 0)
  const videos = sum((r) => r.summary?.new_videos)
  const fetched = sum((r) => r.summary?.transcripts?.fetched)
  const none = sum((r) => r.summary?.transcripts?.none)
  const failed = sum((r) => r.summary?.transcripts?.failed)
  const waiting = pending?.count
    ? `, ${n(pending.count)} waiting for captions${pending.oldest ? ` (oldest uploaded ${kstTime(new Date(pending.oldest))})` : ''}`
    : ''
  const quiet = end && newest !== undefined && ago(end, newest) > YOUTUBE_QUIET_MS
  const problems = [
    none ? `${n(none)} without a transcript after 48 h` : '',
    failed ? `${n(failed)} failed` : '',
    quiet ? `no new video since ${newest ? kstTime(new Date(newest)) : 'ever'}` : '',
  ].filter(Boolean)
  return `${problems.length ? '⚠️' : '✅'} YouTube: ${count(good.length, 'poll', 'polls')}, ${count(videos, 'new video', 'new videos')}, ` +
    `${count(fetched, 'transcript', 'transcripts')} fetched${waiting}${problems.length ? `; ${problems.join(', ')}` : ''}`
}

/**
 * youtube-pages (the hourly sweep of channels the feed couldn't fetch for an hour) over the window: YouTube pages
 * fetched, channel sweeps, new videos found; and how many feed polls failed (youtube-ingest). Each channel is swept at
 * most once an hour, so the pages stay under ~6 × channels × the hours the feed was failing (~12:00–17:00 KST on most
 * days, log 2026-12-27). ⚠️ with failed sweeps (they alert, and are in the failed-runs list); ❌ when it didn't run.
 */
export function youtubePagesReport(runs: Run[]): string {
  const all = runs.filter((r) => r.job === 'youtube-pages')
  const feedRuns = runs.filter((r) => r.job === 'youtube-ingest' && r.ok)
  const sum = (rs: Run[], f: (r: Run) => unknown) => rs.reduce((s, r) => s + (Number(f(r)) || 0), 0)
  const polls = sum(feedRuns, (r) => r.summary?.polled)
  const feedFailed = sum(feedRuns, (r) => r.summary?.feed_failed)
  const feed = polls ? ` (feed: ${n(feedFailed)} of ${count(polls, 'poll', 'polls')} failed)` : ''
  if (!all.length) return `❌ YouTube pages: youtube-pages didn't run${feed}`
  const failedRuns = all.filter((r) => r.ok === false).length
  // A failed sweep fetched pages too, and may have resolved other channels: every run counts
  const pages = sum(all, (r) => r.summary?.pages)
  const sweeps = sum(all, (r) => r.summary?.swept)
  const videos = sum(all, (r) => r.summary?.new_videos)
  return `${failedRuns ? '⚠️' : '✅'} YouTube pages: ${count(pages, 'page', 'pages')} for ${count(sweeps, 'channel sweep', 'channel sweeps')}, ` +
    `${count(videos, 'new video', 'new videos')}${failedRuns ? `; ${count(failedRuns, 'failed sweep', 'failed sweeps')}` : ''}${feed}`
}

/**
 * market-ingest, one job per set, over the window (yesterday 18:00 → today 18:00 KST; `dow` is today's weekday):
 *   market-ingest-live   every 5 min 09:01–01:56 KST Mon–Fri: in the window unless today is Sunday (Saturday's window
 *                        still holds Friday night's runs)
 *   market-ingest-bonds  18:30 KST Mon–Fri: in the window when yesterday was a weekday
 *   market-ingest-us     every 5 min 17:03–09:58 KST, US weekdays: expected when yesterday was a weekday (on
 *                        Monday only its 17:00 KST hour is in the window: not required)
 *   market-ingest-global every 10 min, every day: always in the window
 * One ✅ line when every expected job ran with at least one success; otherwise ❌ naming each one that didn't run, or
 * ran without a single success (its failures are also in the failed-runs list). Null when none was expected or ran.
 */
export function marketReport(runs: Run[], dow: number, end?: Date, usQuote?: string | null): string | null {
  const prevWeekday = ((dow + 6) % 7) >= 1 && ((dow + 6) % 7) <= 5
  const jobs = [
    { job: 'market-ingest-live', label: 'KR', expected: dow !== 0 },
    { job: 'market-ingest-bonds', label: 'KR bonds', expected: prevWeekday },
    { job: 'market-ingest-us', label: 'US', expected: prevWeekday },
    { job: 'market-ingest-global', label: 'gold/silver/BTC', expected: true },
  ]
  const problems: string[] = []
  const parts: string[] = []
  for (const { job, label, expected } of jobs) {
    const all = runs.filter((r) => r.job === job)
    const good = all.filter((r) => r.ok)
    if (!all.length) {
      if (expected) problems.push(`${job} didn't run`)
      continue
    }
    if (!good.length) {
      problems.push(`${job}: no successful run (${count(all.length, 'failed run', 'failed runs')})`)
      continue
    }
    const last = good.reduce((a, b) => (b.started_at > a.started_at ? b : a))
    const at = kstTime(new Date(last.started_at)).slice(6)
    const stocks = typeof last.summary?.stored === 'number' ? `, ${n(last.summary.stored)} stocks` : ''
    parts.push(good.length === 1 ? `${label} ${at}` : `${label} ${count(good.length, 'run', 'runs')}, last ${at}${stocks}`)
  }
  // Runs can be ok while Yahoo serves the last session again (a US holiday, or a stale feed): the prices' own time
  const stale = prevWeekday && end && usQuote !== undefined && ago(end, usQuote) > US_QUOTE_STALE_MS
    ? `US prices are from ${usQuote ? kstTime(new Date(usQuote)) : 'never'} (a US holiday, or stale)`
    : ''
  if (problems.length) return `❌ Markets: ${[...problems, stale].filter(Boolean).join('; ')}${parts.length ? ` (ok: ${parts.join('; ')})` : ''}`
  if (stale) return `⚠️ Markets: ${stale} (${parts.join('; ')})`
  return parts.length ? `✅ Markets: ${parts.join('; ')}` : null
}

/**
 * The Telegram gate over the window, from telegram-ingest's run summaries (telegram-ingest/gating.ts): posts gated,
 * the share labeled noise, failed calls, the backlog after the last run, tokens and their cost at Haiku's price.
 * Null when no run gated (no ANTHROPIC_API_KEY): the gate is off.
 */
export function gateReport(tg: Run[], label = 'Telegram gate'): string | null {
  const gates = tg.map((r) => r.summary?.gate).filter((g) => g && typeof g === 'object')
  if (!gates.length) return null
  const sum = (f: (g: { gated?: number; noise?: number; failed?: number; tokens?: { input?: number; output?: number } }) => number | undefined) =>
    gates.reduce((s, g) => s + (Number(f(g)) || 0), 0)
  const gated = sum((g) => g.gated), noise = sum((g) => g.noise), failed = sum((g) => g.failed)
  const input = sum((g) => g.tokens?.input), output = sum((g) => g.tokens?.output)
  const cost = (input * GATE_PRICE.input + output * GATE_PRICE.output) / 1e6
  const broken = gates.filter((g) => typeof g.error === 'string').length
  const left = [...gates].reverse().find((g) => typeof g.left === 'number')?.left as number | undefined
  const pct = gated ? Math.round((noise / gated) * 100) : 0
  const icon = broken || (failed && failed >= gated) ? '❌' : failed ? '⚠️' : '✅'
  return `${icon} ${label}: ${count(gated, 'post', 'posts')} gated, ${pct}% noise (${n(noise)})` +
    `${failed ? `, ${n(failed)} failed calls` : ''}${broken ? `, ${count(broken, 'run', 'runs')} with every call failing` : ''}` +
    `${left ? `, ${n(left)} still ungated` : ''} · ${M(input)} in / ${M(output)} out tokens ≈ $${cost.toFixed(2)}`
}

/** The latest 18:00 KST (09:00 UTC) at or before `now`: the end of the report's window. */
export function reportWindowEnd(now: Date): Date {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 9))
  return now < end ? new Date(end.getTime() - 86400_000) : end
}

// kis-ingest's snapshots on a trading day by 18:00: every 5 min 09:05–15:20 (76), the 15:40 close, the 17:05 run
export const KIS_SNAPSHOTS = 78

/**
 * A failed run's kind of error: its first error (a run joins several with "; "), with what differs between runs of
 * the same failure masked (channel names and ids, numbers). The same YouTube 503 on 4 channels is one kind, not 6.
 */
export const errorKind = (e: string | null) =>
  (e ?? 'unknown error').split('; ')[0]
    .replace(/t\.me\/s\/[\w-]+/g, 't.me/s/…')
    .replace(/\bUC[\w-]{22}\b/g, 'UC…') // YouTube channel ids
    .replace(/^[\w-]+: (?=feed |t\.me|no public preview)/, '…: ') // "<channel>: <its error>"
    .replace(/\d+/g, '#')
    .slice(0, 100)

export function buildReport({ end, runs, pendingKrxDays, krxLatest, channelErrors, youtubePending, newest = {} }: ReportInput): string {
  const kstEnd = new Date(end.getTime() + 9 * 3600_000)
  const todayIso = kstEnd.toISOString().slice(0, 10)
  const todayYmd = todayIso.replace(/-/g, '')
  const dow = kstEnd.getUTCDay()
  const weekday = dow >= 1 && dow <= 5
  const of = (job: string) => runs.filter((r) => r.job === job)

  // KIS: today's snapshots. A weekday without any, where KIS said "not a trading day", is a holiday.
  const kisToday = of('kis-ingest').filter((r) => r.summary?.date === todayYmd)
  const snapshots = kisToday.filter((r) => r.ok && typeof r.summary?.rows === 'number')
  const holiday = kisToday.some((r) => r.ok && String(r.summary?.skipped ?? '').startsWith('not a trading day'))
  const closed = !weekday || (holiday && !snapshots.length)

  const lines = [`📊 Data pipeline · ${todayIso.slice(5)} (${DOW[dow]})${closed ? ' · market closed' : ''}`]

  if (!closed) {
    if (!kisToday.length) {
      lines.push("❌ KIS: kis-ingest didn't run today")
    } else if (!snapshots.length) {
      lines.push('❌ KIS: no snapshot today')
    } else {
      const last = snapshots.reduce((a, b) => (String(b.summary.as_of) > String(a.summary.as_of) ? b : a))
      const at = kstTime(new Date(last.summary.as_of)).slice(6)
      const afterClose = at >= '15:40'
      const few = snapshots.length < KIS_SNAPSHOTS * ON_SCHEDULE
      const short = krxLatest && last.summary.rows < krxLatest.row_count * 0.95 // a stock list cut short (log 11-30)
      const ok = afterClose && !few && !short
      lines.push(
        `${ok ? '✅' : '⚠️'} KIS: ${count(snapshots.length, 'snapshot', 'snapshots')} today${few ? ` (of ${KIS_SNAPSHOTS} scheduled)` : ''}, ` +
          `last ${at} (${n(last.summary.rows)} stocks${short ? `; KRX's latest day has ${n(krxLatest!.row_count)}` : ''})` +
          (afterClose ? '' : ', none after the 15:40 close'),
      )
    }
  }

  // KRX: the official data for earlier days should be in by now (published ~08:00 the next morning)
  const krxRuns = of('krx-ingest')
  if (!krxRuns.length) {
    lines.push("❌ KRX: krx-ingest didn't run (08:00–10:30)")
  } else if (pendingKrxDays.length) {
    lines.push(`❌ KRX official: ${pendingKrxDays.map((d) => d.slice(5)).join(', ')} not loaded (only KIS data)`)
  } else {
    const loaded = [...new Set(krxRuns.flatMap((r) =>
      Object.entries(r.summary?.results ?? {}).filter(([, v]) => typeof v === 'number' && v > 0).map(([d]) => d)
    ))].sort()
    lines.push(
      `✅ KRX official: latest ${krxLatest ? `${krxLatest.bas_dd.slice(5)} (${n(krxLatest.row_count)} stocks)` : '—'}` +
        (loaded.length ? `, loaded ${loaded.map((d) => `${d.slice(4, 6)}-${d.slice(6)}`).join(', ')}` : ''),
    )
  }

  // Telegram
  const tg = of('telegram-ingest')
  const polls = tg.filter((r) => !r.summary?.gate_only) // ?gate=N runs only gate (telegram-ingest/index.ts)
  if (!polls.length) {
    lines.push("❌ Telegram: telegram-ingest didn't run")
  } else {
    const posts = polls.reduce((s, r) => s + (Number(r.summary?.new_posts) || 0), 0)
    const quiet = newest.telegram !== undefined && ago(end, newest.telegram) > TELEGRAM_QUIET_MS
    lines.push(
      `${quiet ? '⚠️' : '✅'} Telegram: ${count(polls.length, 'poll', 'polls')}, ${count(posts, 'new post', 'new posts')}` +
        (newest.telegram ? `, newest ${kstTime(new Date(newest.telegram))}` : '') +
        (quiet ? ` (none in ${TELEGRAM_QUIET_MS / H} h)` : ''),
    )
  }
  const gateLine = gateReport(tg)
  if (gateLine) lines.push(gateLine)
  if (channelErrors.length) {
    lines.push(
      `⚠️ Telegram channels failing: ${
        channelErrors.map((c) => `${c.username}${c.last_error ? ` (${c.last_error.slice(0, 80)})` : ''}`).join(', ')
      }`,
    )
  }

  lines.push(xReport(runs, end, newest.x))
  const xGate = gateReport(of('x-ingest'), 'X gate')
  if (xGate) lines.push(xGate)

  lines.push(youtubeReport(runs, youtubePending, end, newest.youtube))
  lines.push(youtubePagesReport(runs))

  const marketLine = marketReport(runs, dow, end, newest.usQuote)
  if (marketLine) lines.push(marketLine)

  lines.push(scheduleReport(runs, end, dow))

  // Failed runs, per job
  const failed = runs.filter((r) => r.ok === false) // includes runs stopped at the time limit (ops.ts)
  if (!failed.length) {
    lines.push('✅ No failed runs since yesterday 18:00')
  } else {
    // Each kind of error apart: one permanent failure (a dead channel) can't hide a second, different one
    for (const job of [...new Set(failed.map((r) => r.job))].sort()) {
      const fs = failed.filter((r) => r.job === job)
      const kinds = new Map<string, Run[]>()
      for (const r of fs) kinds.set(errorKind(r.error), [...(kinds.get(errorKind(r.error)) ?? []), r])
      const ranked = [...kinds.values()].sort((a, b) => b.length - a.length)
      const shown = ranked.slice(0, 3).map((rs) => {
        const last = rs[rs.length - 1]
        return `${rs.length}× last ${kstTime(new Date(last.started_at))}: ${(last.error ?? 'unknown error').slice(0, 120)}`
      })
      const more = ranked.length - shown.length
      lines.push(
        `❌ ${job}: ${count(fs.length, 'failed run', 'failed runs')}` +
          (ranked.length > 1 ? ` (${n(ranked.length)} kinds)` : '') + `: ${shown.join(' | ')}` +
          (more ? ` | +${count(more, 'other kind', 'other kinds')}` : ''),
      )
    }
  }
  return lines.join('\n')
}
