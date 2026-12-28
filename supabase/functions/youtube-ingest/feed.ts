// New uploads from each YouTube channel's RSS feed.
//
// The feed (youtube.com/feeds/videos.xml?channel_id=…) is public, needs no key, and lists a channel's newest 15
// uploads with their title, description and publish time. Tables: supabase/migrations/20261120000000_youtube.sql.

import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.119.0'
import { fetchRetry, readableError } from '../_shared/net.ts'

// A channel's first poll keeps only its newest videos; later polls keep everything newer than the oldest stored
export const BACKFILL_VIDEOS = 5
// The feed answers 503 now and then (from any IP; 3 of 12 tries on 2026-11-27): a 5xx or network error is tried again
export const FEED_ATTEMPTS = 3
export const FEED_RETRY_MS = 1500
// It answers in 0.1–0.4 s; 5 s per try keeps a hung connection to ~18 s a channel (3 tries + pauses), not a whole run
export const FEED_TIMEOUT_MS = 5_000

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
