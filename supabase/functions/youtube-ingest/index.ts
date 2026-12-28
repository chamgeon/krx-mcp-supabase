// Polls every active YouTube channel in public.youtube_channels for new uploads (its RSS feed) and fetches the
// transcripts of videos still waiting for one (an Apify actor); hourly, reads the /videos page of channels the feed
// couldn't fetch for an hour. See feed.ts, pages.ts and transcripts.ts.
//
// Called by pg_cron (sql/cron.example.sql). Protected by the x-ingest-secret header.
//
//   POST /functions/v1/youtube-ingest                      -> every 5 min: poll all active channels, then due transcripts
//   POST /functions/v1/youtube-ingest?channel=UC…          -> poll one channel (transcripts too)
//   POST /functions/v1/youtube-ingest?mode=pages           -> hourly (job youtube-pages): sweep unresolved channels
//
// Feed polls: a channel's first poll stores its newest 5 videos (the backfill); later polls, every newer one.
// Transcripts run only when APIFY_API_KEY is set: up to 10 videos a run, newest first. A video whose transcript isn't
// there yet (captions take a while; a live stream has none until it ends) is retried after 15 min, 30 min, 1 h … 8 h,
// and given up on 48 h after it was published. A feed answering 5xx (or not in 5 s) is tried 3 times; a slow run leaves
// the rest for the next one (POLLS_BY_MS, TRANSCRIPTS_BY_MS).
//
// Every channel is polled every run, and a failed feed doesn't fail the run: the feed answers 503 to a third of polls
// ~12:00–17:00 KST, from any IP (log 2026-12-27). A channel with no successful fetch for an hour is "unresolved" and is
// read from its /videos page by the hourly sweep; a sweep that fails is what alerts. The 5-minute run fails (and
// alerts) only when the transcript call fails as a whole; '?channel=' reports its channel's failure too.

import 'jsr:@supabase/functions-js@2.119.0/edge-runtime.d.ts'
import { createClient } from 'npm:@supabase/supabase-js@2.119.0'
import { deadline, monitored, refuse } from '../_shared/ops.ts'
import { pollChannel, type PollResult } from './feed.ts'
import { sweepChannel, type SweepResult, UNRESOLVED_AFTER_MS } from './pages.ts'
import { apifyTranscripts, transcriptBatch, type TranscriptSummary } from './transcripts.ts'

// The run's budget (150 s in all): no channel's poll starts after POLLS_BY_MS (a hung feed takes ~18 s: 3 tries of 5 s),
// and the transcript call (up to 110 s) only before TRANSCRIPTS_BY_MS. Skipped work is the next run's.
const POLLS_BY_MS = 25_000
const TRANSCRIPTS_BY_MS = 30_000
// The sweep: no channel starts after this (a channel is one page of ~0.3–0.5 s; 2 tries of 10 s at worst)
const SWEEP_BY_MS = 100_000

const INGEST_SECRET = Deno.env.get('INGEST_SECRET')!
const APIFY_API_KEY = Deno.env.get('APIFY_API_KEY')
const HERE_REGION = Deno.env.get('SB_REGION') || null // set by Supabase; unset locally
const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false } },
)

const pagesMode = (req: Request) => new URL(req.url).searchParams.get('mode') === 'pages'

Deno.serve(monitored((req) => (pagesMode(req) ? 'youtube-pages' : 'youtube-ingest'), supabase, async (req) => {
  const denied = refuse(req, INGEST_SECRET)
  if (denied) return denied
  return pagesMode(req) ? await sweep() : await poll(req)
}))

async function poll(req: Request): Promise<Response> {
  const runStart = Date.now()
  const only = new URL(req.url).searchParams.get('channel')
  let q = supabase.from('youtube_channels').select('channel_id').eq('active', true)
  if (only) q = q.eq('channel_id', only)
  const { data: channels, error } = await q.order('last_polled_at', { ascending: true, nullsFirst: true })
  if (error) return Response.json({ error: error.message }, { status: 500 })

  const results: PollResult[] = []
  const pollsBy = deadline(POLLS_BY_MS, runStart)
  for (const c of channels ?? []) {
    if (pollsBy.passed()) break // the oldest-polled go first, so the rest are first next run
    results.push(await pollChannel(supabase, c.channel_id))
  }
  const deferred = (channels?.length ?? 0) - results.length

  let transcripts: TranscriptSummary | { error: string } | { skipped: string } | null = null
  if (APIFY_API_KEY && deadline(TRANSCRIPTS_BY_MS, runStart).passed()) {
    transcripts = { skipped: `no time left (${Math.round((Date.now() - runStart) / 1000)} s in)` }
  } else if (APIFY_API_KEY) {
    try {
      transcripts = await transcriptBatch(supabase, apifyTranscripts(APIFY_API_KEY))
    } catch (e) {
      transcripts = { error: `transcripts: ${(e as Error).message}` }
    }
  }

  // A failed feed is in `results` (the report counts them) and on the channel, but not a failed run
  const failedChannel = only && results.some((r) => !r.ok)
  const transcriptError = transcripts && 'error' in transcripts && transcripts.error
  return Response.json(
    {
      ran_in: HERE_REGION,
      polled: results.length,
      feed_failed: results.filter((r) => !r.ok).length,
      ...(deferred ? { deferred } : {}),
      new_videos: results.reduce((n, r) => n + r.new_videos, 0),
      results,
      transcripts,
    },
    { status: failedChannel || transcriptError ? 500 : 200 },
  )
}

/** The hourly sweep: each active channel with no successful fetch for UNRESOLVED_AFTER_MS, from its /videos page. */
async function sweep(): Promise<Response> {
  const runStart = Date.now()
  const before = new Date(runStart - UNRESOLVED_AFTER_MS).toISOString()
  const { data: channels, error } = await supabase.from('youtube_channels').select('channel_id')
    .eq('active', true).or(`last_ok_at.is.null,last_ok_at.lt.${before}`)
    .order('last_ok_at', { ascending: true, nullsFirst: true })
  if (error) return Response.json({ error: error.message }, { status: 500 })

  const results: SweepResult[] = []
  const sweepBy = deadline(SWEEP_BY_MS, runStart)
  for (const c of channels ?? []) {
    if (sweepBy.passed()) break // the longest unresolved go first; the rest are next hour's
    results.push(await sweepChannel(supabase, c.channel_id))
  }
  const deferred = (channels?.length ?? 0) - results.length
  const failed = results.filter((r) => !r.ok)
  return Response.json(
    {
      ran_in: HERE_REGION,
      unresolved: channels?.length ?? 0,
      swept: results.length,
      resolved: results.length - failed.length,
      ...(deferred ? { deferred } : {}),
      pages: results.length, // one /videos page a channel (the daily report counts them)
      new_videos: results.reduce((n, r) => n + r.new_videos, 0),
      results,
    },
    { status: failed.length ? 500 : 200 },
  )
}
