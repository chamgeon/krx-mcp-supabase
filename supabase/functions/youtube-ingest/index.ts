// Polls every active YouTube channel in public.youtube_channels for new uploads (its RSS feed) and fetches the
// transcripts of videos still waiting for one (an Apify actor); see ../_shared/youtube.ts.
//
// Called by pg_cron every 5 minutes (sql/cron.example.sql). Protected by the x-ingest-secret header.
//
//   POST /functions/v1/youtube-ingest                      -> poll all active channels, then fetch due transcripts
//   POST /functions/v1/youtube-ingest?channel=UC…          -> poll one channel (transcripts too)
//
// A channel's first poll stores its newest 5 videos (the backfill); later polls, every newer one. Transcripts run only
// when APIFY_API_KEY is set: up to 10 videos a run, newest first. A video whose transcript isn't there yet (captions
// take a while; a live stream has none until it ends) is retried after 15 min, 30 min, 1 h … 8 h, and given up on 48 h
// after it was published. A feed answering 5xx (or not in 5 s) is tried 3 times; a slow run leaves the rest for the
// next one (POLLS_BY_MS, TRANSCRIPTS_BY_MS). A channel failing 3 polls in a row is retried at most
// hourly. Returns 500 when such a failing channel fails again or the transcript call fails as a whole, so ingest_runs
// records it and the operator is alerted (hourly at most); a channel's first or second failure is only recorded.

import 'jsr:@supabase/functions-js@2.119.0/edge-runtime.d.ts'
import { createClient } from 'npm:@supabase/supabase-js@2.119.0'
import { monitored, refuse } from '../_shared/ops.ts'
import { deadline } from '../_shared/deadline.ts'
import { isDue } from '../_shared/sources.ts'
import { alertingFailures, apifyTranscripts, pollChannel, type PollResult, transcriptBatch, type TranscriptSummary } from '../_shared/youtube.ts'

// The run's budget (150 s in all): no channel's poll starts after POLLS_BY_MS (a hung feed takes ~18 s: 3 tries of 5 s),
// and the transcript call (up to 110 s) only before TRANSCRIPTS_BY_MS. Skipped work is the next run's.
const POLLS_BY_MS = 25_000
const TRANSCRIPTS_BY_MS = 30_000

const INGEST_SECRET = Deno.env.get('INGEST_SECRET')!
const APIFY_API_KEY = Deno.env.get('APIFY_API_KEY')
const HERE_REGION = Deno.env.get('SB_REGION') || null // set by Supabase; unset locally
const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false } },
)

Deno.serve(monitored('youtube-ingest', supabase, async (req) => {
  const runStart = Date.now()
  const denied = refuse(req, INGEST_SECRET)
  if (denied) return denied
  const only = new URL(req.url).searchParams.get('channel')
  let q = supabase.from('youtube_channels').select('channel_id, poll_errors, last_polled_at').eq('active', true)
  if (only) q = q.eq('channel_id', only)
  const { data: channels, error } = await q.order('last_polled_at', { ascending: true, nullsFirst: true })
  if (error) return Response.json({ error: error.message }, { status: 500 })

  // A failing channel (e.g. deleted) is retried at most hourly, unless asked for by name
  const due = (channels ?? []).filter((c) => only || isDue(c))
  const results: PollResult[] = []
  const pollsBy = deadline(POLLS_BY_MS, runStart)
  for (const c of due) {
    if (pollsBy.passed()) break // the oldest-polled go first, so the rest are first next run
    results.push(await pollChannel(supabase, c.channel_id))
  }
  const deferred = due.length - results.length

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

  // A one-off feed error is in `results` and on the channel, but not an alert ('?channel=' always reports)
  const failed = only ? results.filter((r) => !r.ok) : alertingFailures(results)
  return Response.json(
    {
      ran_in: HERE_REGION,
      polled: results.length,
      skipped: (channels?.length ?? 0) - due.length,
      ...(deferred ? { deferred } : {}),
      new_videos: results.reduce((n, r) => n + r.new_videos, 0),
      results,
      transcripts,
    },
    { status: failed.length || (transcripts && 'error' in transcripts && transcripts.error) ? 500 : 200 },
  )
}))
