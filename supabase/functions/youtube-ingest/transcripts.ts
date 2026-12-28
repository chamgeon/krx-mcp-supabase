// Transcripts of videos still waiting for one. YouTube's caption files refuse cloud IPs, so they come from Apify's
// apihq/youtube-transcript-scraper (up to 50 videos a run, one record per video, a failed video not charged).

import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.119.0'
import { readableError, runActor } from '../_shared/net.ts'

// Transcripts fetched per run (one Apify call per language), so a run stays well inside the 150 s limit
export const TRANSCRIPTS_PER_RUN = 10
// Pause before the next try of a video whose transcript isn't there yet, by attempts so far; the last one repeats
export const RETRY_MINUTES = [15, 30, 60, 120, 240, 480]
// A video still without a transcript this long after it was published is given up on ('none')
export const GIVE_UP_AFTER_MS = 48 * 3600_000
export const APIFY_ACTOR = 'apihq~youtube-transcript-scraper'
const APIFY_TIMEOUT_S = 100 // the actor's run limit; our request waits a little longer

/** One record from the actor: a transcript, or why there isn't one. */
export type ActorRecord = {
  success: boolean
  video_id: string
  language?: string
  is_auto_generated?: boolean
  transcript?: { text: string; start: number; duration: number }[]
  metadata?: { duration_seconds?: number }
  code?: string
  error?: string
}
export type TranscriptSource = (videoIds: string[], language: string) => Promise<ActorRecord[]>

/** Calls the Apify actor synchronously: one run for up to 50 videos, its records as the answer. */
export function apifyTranscripts(token: string, fetcher: typeof fetch = fetch): TranscriptSource {
  return (videoIds, language) =>
    runActor<ActorRecord>(token, APIFY_ACTOR, { videoIds, language, metadata: true }, { timeoutS: APIFY_TIMEOUT_S, fetcher })
}

type Pending = { video_id: string; channel_id: string; published_at: string; attempts: number; language: string }
export type Outcome =
  | { status: 'ok'; transcript: string; segments: unknown[]; lang: string; auto: boolean; duration: number | null }
  | { status: 'pending' | 'none' | 'failed'; error: string; next_attempt_at?: string }

/**
 * What to do with a video given the actor's record (or none). A transcript in another language than asked for isn't
 * taken: YouTube lists auto-translated tracks too, and the channel's own one may still be on its way.
 */
export function outcomeOf(v: Pending, r: ActorRecord | undefined, now = Date.now()): Outcome {
  if (r?.success && r.transcript?.length && (r.language ?? '').split('-')[0] === v.language.split('-')[0]) {
    const text = r.transcript.map((s) => s.text.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ')
    if (text) {
      return {
        status: 'ok',
        transcript: text,
        segments: r.transcript,
        lang: r.language!,
        auto: !!r.is_auto_generated,
        duration: r.metadata?.duration_seconds ?? null,
      }
    }
  }
  const why = !r
    ? 'no record for this video in the actor\'s answer'
    : r.success
    ? (r.transcript?.length ? `only a ${r.language} transcript, not ${v.language}` : 'empty transcript')
    : `${r.code ?? 'error'}: ${r.error ?? ''}`.trim()
  if (r?.code === 'VALIDATION_FAILED') return { status: 'failed', error: why }
  if (now - Date.parse(v.published_at) > GIVE_UP_AFTER_MS) return { status: 'none', error: why }
  const wait = RETRY_MINUTES[Math.min(v.attempts, RETRY_MINUTES.length - 1)]
  return { status: 'pending', error: why, next_attempt_at: new Date(now + wait * 60_000).toISOString() }
}

export type TranscriptSummary = { fetched: number; waiting: number; none: number; failed: number; left: number; error?: string }

/**
 * Fetches transcripts for the videos that are due (newest first, TRANSCRIPTS_PER_RUN at most), one actor call per
 * language. A call that fails as a whole (key, Apify down) leaves its videos as they were, for the next run, and is
 * reported as `error` (the run fails and alerts); one video's failure is only that video's. Each actor call's outcomes
 * are saved in one request (youtube_save_transcripts), and `left` is counted only when it can't be known already.
 */
export async function transcriptBatch(supabase: SupabaseClient, source: TranscriptSource, limit = TRANSCRIPTS_PER_RUN): Promise<TranscriptSummary> {
  const now = new Date()
  const { data, error } = await supabase.from('youtube_videos')
    .select('video_id, channel_id, published_at, attempts, youtube_channels!inner(language)')
    .eq('transcript_status', 'pending').lte('next_attempt_at', now.toISOString())
    .order('published_at', { ascending: false }).limit(limit)
  if (error) throw new Error(`pending videos: ${error.message}`)
  const due: Pending[] = (data ?? []).map((r) => ({
    video_id: r.video_id,
    channel_id: r.channel_id,
    published_at: r.published_at,
    attempts: r.attempts,
    language: (r.youtube_channels as unknown as { language: string }).language,
  }))
  const sum: TranscriptSummary = { fetched: 0, waiting: 0, none: 0, failed: 0, left: 0 }
  const errors: string[] = []
  const byLang = new Map<string, Pending[]>()
  for (const v of due) byLang.set(v.language, [...(byLang.get(v.language) ?? []), v])
  for (const [language, videos] of byLang) {
    let records: ActorRecord[]
    try {
      records = await source(videos.map((v) => v.video_id), language)
    } catch (e) {
      errors.push(readableError((e as Error).message))
      continue
    }
    const byId = new Map(records.map((r) => [r.video_id, r]))
    const rows = videos.map((v) => {
      const o = outcomeOf(v, byId.get(v.video_id), now.getTime())
      if (o.status === 'ok') sum.fetched++
      else if (o.status === 'pending') sum.waiting++
      else sum[o.status]++
      return o.status === 'ok'
        ? { video_id: v.video_id, status: 'ok', attempts: v.attempts + 1, transcript: o.transcript, segments: o.segments, lang: o.lang, auto: o.auto, duration: o.duration }
        : { video_id: v.video_id, status: o.status, attempts: v.attempts + 1, error: o.error, next_attempt_at: o.next_attempt_at ?? null }
    })
    const { error: uErr } = await supabase.rpc('youtube_save_transcripts', { p_rows: rows })
    if (uErr) throw new Error(`save transcripts (${language}): ${uErr.message}`)
  }
  // Videos still due: when this run took every due video (fewer than `limit`), it's those whose actor call failed
  // (the others are done or wait 15+ minutes); the count is asked only when more may be waiting
  if (due.length < limit) sum.left = due.length - sum.fetched - sum.waiting - sum.none - sum.failed
  else {
    const { count } = await supabase.from('youtube_videos').select('video_id', { count: 'exact', head: true })
      .eq('transcript_status', 'pending').lte('next_attempt_at', new Date().toISOString())
    sum.left = count ?? 0
  }
  if (errors.length) sum.error = `transcripts: ${errors.join('; ')}`
  return sum
}
