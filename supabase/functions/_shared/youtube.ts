// YouTube channels: new uploads from each channel's RSS feed, transcripts from an Apify actor.
//
// The feed (youtube.com/feeds/videos.xml?channel_id=…) is public, needs no key, and lists a channel's newest 15
// uploads with their title, description and publish time. It answers from Supabase's regions (checked 2026-11-20 from
// ap-south-1), unlike YouTube's caption files, which refuse cloud IPs: transcripts come from Apify's
// apihq/youtube-transcript-scraper (up to 50 videos a run, one record per video, a failed video not charged).
//
// Used by youtube-ingest (scheduled polling, the hourly page sweep). Tables: supabase/migrations/20261120000000_youtube.sql,
// 20261227000000_youtube_pages.sql.

import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.119.0'
import { fetchRetry, readableError, runActor } from './net.ts'

// A channel's first poll keeps only its newest videos; later polls keep everything newer than the oldest stored
export const BACKFILL_VIDEOS = 5
// Transcripts fetched per run (one Apify call per language), so a run stays well inside the 150 s limit
export const TRANSCRIPTS_PER_RUN = 10
// Pause before the next try of a video whose transcript isn't there yet, by attempts so far; the last one repeats
export const RETRY_MINUTES = [15, 30, 60, 120, 240, 480]
// A video still without a transcript this long after it was published is given up on ('none')
export const GIVE_UP_AFTER_MS = 48 * 3600_000
// The feed answers 503 now and then (from any IP; 3 of 12 tries on 2026-11-27): a 5xx or network error is tried again
export const FEED_ATTEMPTS = 3
export const FEED_RETRY_MS = 1500
// It answers in 0.1–0.4 s; 5 s per try keeps a hung connection to ~18 s a channel (3 tries + pauses), not a whole run
export const FEED_TIMEOUT_MS = 5_000
export const APIFY_ACTOR = 'apihq~youtube-transcript-scraper'
const APIFY_TIMEOUT_S = 100 // the actor's run limit; our request waits a little longer

export type FeedEntry = { video_id: string; title: string; description: string; published_at: string; short: boolean }
export type Feed = { title: string | null; entries: FeedEntry[] }

const feedUrl = (channelId: string) => `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`

function decodeXml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}
const tag = (xml: string, name: string) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))
  return m ? decodeXml(m[1]).trim() : null
}

/** The feed's Atom XML → channel title and entries, newest first as in the feed. Entries without an id or time are skipped. */
export function parseFeed(xml: string): Feed {
  const head = xml.split('<entry>')[0]
  const entries: FeedEntry[] = []
  for (const block of xml.split('<entry>').slice(1)) {
    const id = tag(block, 'yt:videoId')
    const published = tag(block, 'published')
    if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id) || !published || isNaN(Date.parse(published))) continue
    const link = block.match(/<link[^>]*href="([^"]+)"/)?.[1] ?? ''
    entries.push({
      video_id: id,
      title: tag(block, 'title') ?? '',
      description: tag(block, 'media:description') ?? '',
      published_at: new Date(published).toISOString(),
      short: link.includes('/shorts/'),
    })
  }
  return { title: tag(head, 'title'), entries }
}

/**
 * The transcript language to ask for, guessed from the channel's title and newest video titles (the feed carries no
 * language): Korean when most titles have Hangul, Japanese when most have kana, else English. A channel in another
 * language is given one explicitly (add_youtube_channel's language).
 */
export function guessLanguage(feed: Feed): string {
  const titles = [feed.title ?? '', ...feed.entries.slice(0, 10).map((e) => e.title)].filter(Boolean)
  if (!titles.length) return 'ko'
  const share = (re: RegExp) => titles.filter((t) => re.test(t)).length / titles.length
  if (share(/\p{Script=Hangul}/u) >= 0.5) return 'ko'
  if (share(/[\p{Script=Hiragana}\p{Script=Katakana}]/u) >= 0.5) return 'ja'
  return 'en'
}

export async function fetchFeed(channelId: string, fetcher: typeof fetch = fetch, retryMs = FEED_RETRY_MS): Promise<Feed> {
  const res = await fetchRetry(feedUrl(channelId), { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; kr-stock-mcp/1.0)' } }, {
    attempts: FEED_ATTEMPTS,
    timeoutMs: FEED_TIMEOUT_MS,
    pauseMs: retryMs,
    retry5xx: true,
    label: `feed ${channelId}`,
    fetcher,
  })
  if (!res.ok) throw new Error(`feed ${channelId}: HTTP ${res.status}${res.status >= 500 ? ` (${FEED_ATTEMPTS} tries)` : ''}`)
  const xml = await res.text()
  if (!xml.includes('<feed')) throw new Error(`feed ${channelId}: not an Atom feed`)
  return parseFeed(xml)
}

// `errors`: the channel's failed feed polls in a row after this one (0 when it went well)
export type PollResult = { channel: string; ok: boolean; new_videos: number; errors: number; error?: string }

/**
 * Polls one channel's feed: stores its new videos (transcripts pending) and updates the channel's poll state. Shorts
 * are never stored; a first poll stores only the newest BACKFILL_VIDEOS, later polls every video at least as new as
 * the oldest stored. A successful poll is one database request: youtube_save_poll (migration 20261210000001) picks
 * the videos and saves them with the channel's state (each request is a ~2.6 KB API log entry, log 2026-12-10).
 */
export async function pollChannel(
  supabase: SupabaseClient,
  channelId: string,
  fetcher: typeof fetch = fetch,
  retryMs = FEED_RETRY_MS,
): Promise<PollResult> {
  try {
    const feed = await fetchFeed(channelId, fetcher, retryMs)
    const { data: stored, error } = await supabase.rpc('youtube_save_poll', {
      p_channel: channelId,
      p_entries: feed.entries.filter((e) => !e.short).map(({ short: _s, ...e }) => e),
      p_title: feed.title,
      p_first: BACKFILL_VIDEOS,
    })
    if (error) throw new Error(`save videos: ${error.message}`)
    return { channel: channelId, ok: true, new_videos: (stored as number | null) ?? 0, errors: 0 }
  } catch (e) {
    const msg = readableError((e as Error).message)
    const { data: cur } = await supabase.from('youtube_channels').select('poll_errors').eq('channel_id', channelId).single()
    const errors = (cur?.poll_errors ?? 0) + 1
    await supabase.from('youtube_channels').update({
      last_polled_at: new Date().toISOString(),
      last_error: msg.slice(0, 500),
      poll_errors: errors,
    }).eq('channel_id', channelId)
    return { channel: channelId, ok: false, new_videos: 0, errors, error: msg }
  }
}

// ---- Pages: the hourly sweep of channels the feed couldn't fetch ----
//
// The feed answers 503 to a third of polls ~12:00–17:00 KST, from any IP, while the channel's /videos page answers
// (log 2026-12-27). A channel with no successful fetch for UNRESOLVED_AFTER_MS is read from its /videos page (the newest
// 30 uploads, ids only; no Shorts or live streams, which have their own tabs: those wait for the feed) and each new
// video's watch page (exact upload time, original title, description). No Accept-Language header: with one, YouTube
// serves machine-translated titles.

// A channel with no successful fetch (feed or page) for this long is swept
export const UNRESOLVED_AFTER_MS = 3600_000
// Watch pages read per channel per sweep: the newest new videos (a channel uploads a few a day)
export const WATCH_PER_CHANNEL = 5
const PAGE_TIMEOUT_MS = 10_000
const PAGE_HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; kr-stock-mcp/1.0)' }

/**
 * The JSON object a YouTube page assigns to `name` in a script (`var ytInitialData = {…};`), or null when it isn't
 * there. Matched by braces, outside strings, so whatever follows the object doesn't matter.
 */
export function embeddedJson(html: string, name: string): unknown | null {
  const at = html.search(new RegExp(`\\b${name}\\s*=\\s*\\{`))
  if (at < 0) return null
  const start = html.indexOf('{', at)
  let depth = 0, inString = false
  for (let i = start; i < html.length; i++) {
    const c = html[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1))
      } catch {
        return null
      }
    }
  }
  return null
}

/** The video ids on a channel's /videos page, newest first; null when the page has no ytInitialData (not the page). */
export function parseVideosPage(html: string): string[] | null {
  const data = embeddedJson(html, 'ytInitialData')
  if (!data) return null
  const ids: string[] = []
  const walk = (o: unknown) => {
    if (Array.isArray(o)) return o.forEach(walk)
    if (!o || typeof o !== 'object') return
    const r = o as Record<string, unknown>
    const lockup = r.lockupViewModel as { contentId?: string; contentType?: string } | undefined
    if (lockup?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' && lockup.contentId) ids.push(lockup.contentId)
    const legacy = r.videoRenderer as { videoId?: string } | undefined // the layout before lockups
    if (legacy?.videoId) ids.push(legacy.videoId)
    for (const v of Object.values(r)) walk(v)
  }
  walk(data)
  return [...new Set(ids)].filter((id) => /^[A-Za-z0-9_-]{11}$/.test(id))
}

export type WatchInfo = {
  video_id: string
  channel_id: string
  title: string
  description: string
  published_at: string
  upcoming: boolean // a scheduled premiere or live stream: not out yet
}

/** A watch page's video: from ytInitialPlayerResponse (videoDetails, microformat). Null when it isn't there. */
export function parseWatchPage(html: string): WatchInfo | null {
  // deno-lint-ignore no-explicit-any
  const p = embeddedJson(html, 'ytInitialPlayerResponse') as any
  const d = p?.videoDetails
  const mf = p?.microformat?.playerMicroformatRenderer
  const published = mf?.publishDate ?? mf?.uploadDate
  if (!d?.videoId || !d?.channelId || !published || isNaN(Date.parse(published))) return null
  return {
    video_id: d.videoId,
    channel_id: d.channelId,
    title: d.title ?? '',
    description: d.shortDescription ?? '',
    published_at: new Date(published).toISOString(),
    upcoming: !!d.isUpcoming,
  }
}

async function fetchPage(url: string, what: string, fetcher: typeof fetch): Promise<string> {
  const res = await fetchRetry(url, { headers: PAGE_HEADERS }, { attempts: 2, timeoutMs: PAGE_TIMEOUT_MS, retry5xx: true, label: what, fetcher })
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`${what}: HTTP ${res.status}`)
  }
  return await res.text()
}

// `pages`: YouTube pages fetched for this channel (its /videos page and the watch pages)
export type SweepResult = { channel: string; ok: boolean; new_videos: number; pages: number; error?: string }

/**
 * Sweeps one channel: reads its /videos page, takes the videos above the newest one already stored (WATCH_PER_CHANNEL
 * at most), reads each one's watch page, and stores them with youtube_save_poll (p_feed false: the feed's poll state
 * is left as it is, last_ok_at is set). All or nothing: a page that fails stores nothing, and the channel is swept again
 * next hour. A page without videos is a failure: YouTube changed the page or is refusing us (a channel with no regular
 * uploads would show none too; none of ours).
 */
export async function sweepChannel(supabase: SupabaseClient, channelId: string, fetcher: typeof fetch = fetch): Promise<SweepResult> {
  let pages = 0
  try {
    pages++
    const ids = parseVideosPage(await fetchPage(`https://www.youtube.com/channel/${channelId}/videos`, `videos page ${channelId}`, fetcher))
    if (!ids?.length) throw new Error(`videos page ${channelId}: ${ids ? 'no videos found' : 'no page data'} (page changed, or refused)`)
    const { data: known, error: kErr } = await supabase.from('youtube_videos').select('video_id').in('video_id', ids)
    if (kErr) throw new Error(`stored videos: ${kErr.message}`)
    const have = new Set((known ?? []).map((r) => r.video_id as string))
    const firstKnown = ids.findIndex((id) => have.has(id))
    const fresh = (firstKnown < 0 ? ids : ids.slice(0, firstKnown)).slice(0, WATCH_PER_CHANNEL)
    const entries: Omit<FeedEntry, 'short'>[] = []
    for (const id of fresh) {
      pages++
      const info = parseWatchPage(await fetchPage(`https://www.youtube.com/watch?v=${id}`, `watch page ${id}`, fetcher))
      if (!info) throw new Error(`watch page ${id}: no video data (page changed, or refused)`)
      if (info.channel_id !== channelId || info.upcoming) continue
      entries.push({ video_id: info.video_id, title: info.title, description: info.description, published_at: info.published_at })
    }
    const { data: stored, error } = await supabase.rpc('youtube_save_poll', {
      p_channel: channelId,
      p_entries: entries,
      p_first: BACKFILL_VIDEOS,
      p_feed: false,
    })
    if (error) throw new Error(`save videos: ${error.message}`)
    return { channel: channelId, ok: true, new_videos: (stored as number | null) ?? 0, pages }
  } catch (e) {
    return { channel: channelId, ok: false, new_videos: 0, pages, error: readableError((e as Error).message) }
  }
}

// ---- Transcripts ----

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

// ---- Channels people add (mcp: add_youtube_channel) ----

/**
 * A channel id from what people paste: a channel id (UC…), a youtube.com/channel/UC… link, an @handle (or its
 * youtube.com/@handle link), which is looked up on the channel's page (its canonical link names the channel id; the
 * page loads from Supabase's regions, checked 2026-11-20), or a video link (watch?v=, youtu.be/, shorts/, live/,
 * embed/), whose channel comes from YouTube's public oEmbed (author_url: the channel's @handle link). Null when it
 * isn't one of these, or the handle or video doesn't exist.
 */
export async function resolveChannel(input: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  let s = input.trim()
  const id = s.match(/(?:^|\/channel\/)(UC[A-Za-z0-9_-]{22})(?:$|[/?#])/)
  if (id) return id[1]
  const video = videoIdOf(s)
  if (video) {
    const res = await fetcher(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${video}`)}`)
    if (res.status === 404 || res.status === 400 || res.status === 401) return null // no such video, or private
    if (!res.ok) throw new Error(`youtube oembed for ${video}: HTTP ${res.status}`)
    const author = String((await res.json()).author_url ?? '')
    const byId = author.match(/\/channel\/(UC[A-Za-z0-9_-]{22})/)
    if (byId) return byId[1]
    s = author
  }
  const handle = s.match(/^(?:https?:\/\/)?(?:(?:www|m)\.)?(?:youtube\.com\/)?@([^/?#\s]+)/)
  if (!handle) return null
  const res = await fetcher(`https://www.youtube.com/@${encodeURIComponent(decodeURIComponent(handle[1]))}`, {
    headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'ko,en;q=0.8' },
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`youtube.com/@${handle[1]}: HTTP ${res.status}`)
  const html = await res.text()
  return html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/)?.[1] ??
    html.match(/"channelId":"(UC[A-Za-z0-9_-]{22})"/)?.[1] ?? null
}

/** The video id in a YouTube video link (watch?v=, youtu.be/, shorts/, live/, embed/), else null. */
export function videoIdOf(input: string): string | null {
  const s = input.trim()
  return s.match(/^(?:https?:\/\/)?(?:(?:www|m|music)\.)?youtube\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|live\/|embed\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/)?.[1] ??
    s.match(/^(?:https?:\/\/)?youtu\.be\/([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/)?.[1] ?? null
}

// ---- Reading transcripts in parts (mcp: get_youtube_transcript) ----
// A transcript runs ~500 characters a minute: 2–8k for a 5–15 minute video, 60k+ for a two-hour live stream. MCP
// clients cap a tool's answer (Claude Code warns above ~10k tokens and cuts at 25k; others are similar or stricter),
// so the tool returns one part at a time, cut at a segment, and says where the next one starts.

export type Segment = { start: number; duration: number; text: string }

/** 75 → "1:15", 3725 → "1:02:05" */
export function clock(seconds: number): string {
  const t = Math.max(0, Math.floor(seconds))
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

const segText = (s: Segment) => s.text.replace(/\s+/g, ' ').trim()

/**
 * The part of a transcript from `fromSeconds`, at most `maxChars` (at least one segment), with a [m:ss] marker at
 * each new minute so an answer can point into the video. `next_from` is where the next part starts (null at the end).
 */
export function transcriptPart(segments: Segment[], fromSeconds: number, maxChars: number) {
  const segs = segments.filter((s) => segText(s))
  const first = segs.findIndex((s) => s.start >= fromSeconds - 1e-6)
  if (first < 0) return { text: '', from: null, to: null, next_from: null }
  let text = ''
  let minute = -1
  let i = first
  for (; i < segs.length; i++) {
    const m = Math.floor(segs[i].start / 60)
    const piece = (m !== minute ? `${text ? '\n' : ''}[${clock(segs[i].start)}] ` : ' ') + segText(segs[i])
    if (text && text.length + piece.length > maxChars) break
    text += piece
    minute = m
  }
  const last = segs[i - 1]
  return { text, from: segs[first].start, to: last.start + last.duration, next_from: i < segs.length ? segs[i].start : null }
}

/**
 * Where a word or phrase comes up in a transcript: up to `max` excerpts of about ±`around` characters, with the time
 * each starts at. Spaces are optional between the query's characters (auto-captions space Korean words loosely).
 */
export function transcriptMatches(segments: Segment[], query: string, max = 8, around = 160) {
  const q = query.replace(/\s+/g, '')
  if (!q) return []
  const segs = segments.filter((s) => segText(s))
  const starts: number[] = [] // character offset of each segment in the joined text
  let joined = ''
  for (const s of segs) {
    starts.push(joined.length + (joined ? 1 : 0))
    joined += (joined ? ' ' : '') + segText(s)
  }
  const re = new RegExp([...q].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'), 'gi')
  const out: { at: number; time: string; excerpt: string }[] = []
  let lastEnd = -1
  for (const m of joined.matchAll(re)) {
    if (m.index! < lastEnd) continue // inside the previous excerpt
    const from = Math.max(0, m.index! - around), to = Math.min(joined.length, m.index! + m[0].length + around)
    let k = 0
    while (k + 1 < starts.length && starts[k + 1] <= m.index!) k++
    out.push({ at: segs[k].start, time: clock(segs[k].start), excerpt: (from ? '…' : '') + joined.slice(from, to) + (to < joined.length ? '…' : '') })
    lastEnd = to
    if (out.length >= max) break
  }
  return out
}
