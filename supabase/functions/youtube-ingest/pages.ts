// The hourly sweep of channels the feed couldn't fetch.
//
// The feed answers 503 to a third of polls ~12:00–17:00 KST, from any IP, while the channel's /videos page answers
// (log 2026-12-27). A channel with no successful fetch for UNRESOLVED_AFTER_MS is read from its /videos page: the newest
// 30 uploads (no Shorts or live streams, which have their own tabs: those wait for the feed) with their titles and how
// long ago they came out. So a swept video's time is approximate ("2 hours ago": under an hour off; "1 day ago": under a
// day) and it has no description. Watch pages have both, but answer 429 from Supabase's regions (checked 2026-12-28).
// No Accept-Language header: with one, YouTube serves machine-translated titles.
// Migration: supabase/migrations/20261227000000_youtube_pages.sql.

import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.119.0'
import { fetchRetry, readableError } from '../_shared/net.ts'
import { embeddedJson } from '../_shared/youtube.ts'
import { BACKFILL_VIDEOS } from './feed.ts'

// A channel with no successful fetch (feed or page) for this long is swept
export const UNRESOLVED_AFTER_MS = 3600_000
const PAGE_TIMEOUT_MS = 10_000
const PAGE_HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; kr-stock-mcp/1.0)' }

const AGO_MS: Record<string, number> = {
  second: 1000, minute: 60_000, hour: 3600_000, day: 86400_000, week: 7 * 86400_000, month: 30 * 86400_000, year: 365 * 86400_000,
  초: 1000, 분: 60_000, 시간: 3600_000, 일: 86400_000, 주: 7 * 86400_000, 개월: 30 * 86400_000, 년: 365 * 86400_000,
}
/** "2 hours ago" / "2시간 전" (YouTube answers in the language of the visitor's region) → ms, or null when it's neither. */
export function agoMs(text: string): number | null {
  const m = text.match(/(\d+)\s*(second|minute|hour|day|week|month|year)s?\s+ago/i) ?? text.match(/(\d+)\s*(초|분|시간|일|주|개월|년)\s*전/)
  return m ? Number(m[1]) * AGO_MS[m[2].toLowerCase()] : null
}

// `ago_ms`: how long ago it came out; null when the page doesn't say (a premiere that isn't out yet)
export type PageVideo = { video_id: string; title: string; ago_ms: number | null }

/** The videos on a channel's /videos page, newest first; null when the page has no ytInitialData (not the page). */
export function parseVideosPage(html: string): PageVideo[] | null {
  const data = embeddedJson(html, 'ytInitialData')
  if (!data) return null
  const videos = new Map<string, PageVideo>()
  const add = (id: unknown, title: unknown, times: unknown[]) => {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id) || videos.has(id)) return
    const ago = times.map((t) => (typeof t === 'string' ? agoMs(t) : null)).find((ms) => ms !== null)
    videos.set(id, { video_id: id, title: typeof title === 'string' ? title : '', ago_ms: ago ?? null })
  }
  // deno-lint-ignore no-explicit-any
  const walk = (o: any) => {
    if (Array.isArray(o)) return o.forEach(walk)
    if (!o || typeof o !== 'object') return
    const lockup = o.lockupViewModel
    if (lockup?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
      const meta = lockup.metadata?.lockupMetadataViewModel
      // deno-lint-ignore no-explicit-any
      const parts = (meta?.metadata?.contentMetadataViewModel?.metadataRows ?? []).flatMap((row: any) => row.metadataParts ?? [])
      // deno-lint-ignore no-explicit-any
      add(lockup.contentId, meta?.title?.content, parts.map((part: any) => part.text?.content))
    }
    const legacy = o.videoRenderer // the layout before lockups
    if (legacy) add(legacy.videoId, legacy.title?.runs?.[0]?.text, [legacy.publishedTimeText?.simpleText])
    Object.values(o).forEach(walk)
  }
  walk(data)
  return [...videos.values()]
}

async function fetchPage(url: string, what: string, fetcher: typeof fetch): Promise<string> {
  const res = await fetchRetry(url, { headers: PAGE_HEADERS }, { attempts: 2, timeoutMs: PAGE_TIMEOUT_MS, retry5xx: true, label: what, fetcher })
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`${what}: HTTP ${res.status}`)
  }
  return await res.text()
}

export type SweepResult = { channel: string; ok: boolean; new_videos: number; error?: string }

/**
 * Sweeps one channel: reads its /videos page and stores the videos above the newest one already stored, with
 * youtube_save_poll (p_feed false: the feed's poll state is left as it is, last_ok_at is set). A video whose time the
 * page doesn't say isn't out yet and is skipped. A page that can't be read stores nothing, and the channel is swept again
 * next hour; so is one without videos, or with no readable time at all: YouTube changed the page or is refusing us (a
 * channel with no regular uploads would show none too; none of ours).
 */
export async function sweepChannel(supabase: SupabaseClient, channelId: string, fetcher: typeof fetch = fetch): Promise<SweepResult> {
  try {
    const label = `videos page ${channelId}`
    const videos = parseVideosPage(await fetchPage(`https://www.youtube.com/channel/${channelId}/videos`, label, fetcher))
    if (!videos?.length) throw new Error(`${label}: ${videos ? 'no videos found' : 'no page data'} (page changed, or refused)`)
    if (videos.every((v) => v.ago_ms === null)) throw new Error(`${label}: no publish times found (page changed)`)
    const { data: known, error: kErr } = await supabase.from('youtube_videos').select('video_id').in('video_id', videos.map((v) => v.video_id))
    if (kErr) throw new Error(`stored videos: ${kErr.message}`)
    const have = new Set((known ?? []).map((r) => r.video_id as string))
    const firstKnown = videos.findIndex((v) => have.has(v.video_id))
    const now = Date.now()
    const entries = (firstKnown < 0 ? videos : videos.slice(0, firstKnown)).flatMap((v, i) =>
      v.ago_ms === null ? [] : [{
        video_id: v.video_id,
        title: v.title,
        description: '',
        published_at: new Date(now - v.ago_ms - i * 1000).toISOString(), // 1 s apart: "1 day ago" twice keeps the page's order
      }]
    )
    const { data: stored, error } = await supabase.rpc('youtube_save_poll', {
      p_channel: channelId,
      p_entries: entries,
      p_first: BACKFILL_VIDEOS,
      p_feed: false,
    })
    if (error) throw new Error(`save videos: ${error.message}`)
    return { channel: channelId, ok: true, new_videos: (stored as number | null) ?? 0 }
  } catch (e) {
    return { channel: channelId, ok: false, new_videos: 0, error: readableError((e as Error).message) }
  }
}
