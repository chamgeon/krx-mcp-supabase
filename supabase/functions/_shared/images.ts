// A post's images, downloaded for Claude to look at: the gate reads a chart posted with a one-line caption (or none),
// and (later) an MCP tool shows them on request. Telegram and X posts alike.
//
// X: x_posts.media holds pbs.twimg.com links, which don't expire; we ask for the "medium" size (≤1200 px).
// Telegram: we store no image links, because the preview's links (cdn*.telesco.pe/file/…) expire (a 2-week-old one
// is a 404; the CDN says max-age 3 h). Instead the post's own embed page (t.me/<channel>/<id>?embed=1) is read when
// the images are needed: it lists every photo of the post, all of an album's (an album is one stored post, its first
// id), and a video's thumbnail. One request per post. Telegram hides some channels' pages from some regions (see
// ./telegram.ts): the gate fetches from Seoul directly; mcp (Mumbai) through telegram-ingest's ?embed relay
// (relayEmbeds). The image files themselves (the CDN) are fetched from wherever the caller runs.

import { parseHTML } from 'npm:linkedom@0.18.5'
import { fetchRetry } from './net.ts'
import { channelName, type RawPage } from './telegram.ts'

export const MAX_IMAGES = 4 // per post: an album can hold 10; the first few carry the point
const MAX_BYTES = 3_500_000 // Claude takes up to 5 MB per image as base64 (4/3 of the bytes)
const TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const
const UA = 'Mozilla/5.0 (compatible; kr-stock-mcp/1.0; public channel reader)'

export type ImageType = typeof TYPES[number]
export type ImageLink = { url: string; kind: 'photo' | 'video' } // video: its thumbnail
export type PostImage = ImageLink & { media_type: ImageType; data: string } // data: base64
export type PostRef =
  | { source: 'telegram'; username: string; msg_id: number }
  | { source: 'x'; media: string[] }

/** A post named the way people paste it: a t.me link (t.me/<channel>/<id>, t.me/s/…), "<channel>/<id>", an x.com
 * or twitter.com status link, or an X post id. Null when it's none of these. */
export function parsePostRef(input: string): { source: 'telegram'; username: string; msg_id: number } | { source: 'x'; id: string } | null {
  const s = input.trim()
  const x = s.match(/^(?:https?:\/\/)?(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]+\/status(?:es)?\/(\d{5,20})(?:$|[/?#])/)
  if (x) return { source: 'x', id: x[1] }
  if (/^\d{15,20}$/.test(s)) return { source: 'x', id: s }
  const tg = s.match(/^(?:https?:\/\/)?(?:(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?)?@?([A-Za-z][A-Za-z0-9_]{3,31})\/(\d{1,12})(?:$|[/?#])/)
  const username = tg && channelName(tg[1])
  return username ? { source: 'telegram', username, msg_id: Number(tg![2]) } : null
}

// ---- Telegram embed pages: from here, or through the relay ----

export type EmbedSource = (channel: string, msgId: number) => Promise<RawPage>

const embedUrl = (channel: string, msgId: number) => `https://t.me/${channel}/${msgId}?embed=1&mode=tme`

/** A post's embed page, fetched from here; a redirect comes back as its status (not followed). */
export function directEmbed(fetcher: typeof fetch = fetch): EmbedSource {
  return async (channel, msgId) => {
    const res = await fetchRetry(embedUrl(channel, msgId), { headers: { 'User-Agent': UA }, redirect: 'manual' }, {
      fetcher,
      label: `t.me/${channel}/${msgId}`,
    })
    const html = await res.text()
    return { status: res.status, html: res.ok ? html : '' }
  }
}

/**
 * Embed pages through telegram-ingest's ?embed relay in `region` (x-region), as relayPages does for preview pages.
 * If the relay itself fails, the page is fetched from here instead.
 */
export function relayEmbeds(supabaseUrl: string, secret: string, region: string, fallback: EmbedSource = directEmbed()): EmbedSource {
  return async (channel, msgId) => {
    try {
      const res = await fetch(`${supabaseUrl}/functions/v1/telegram-ingest?embed=${channel}/${msgId}`, {
        method: 'POST',
        headers: { 'x-ingest-secret': secret, 'x-region': region },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = await res.json() as RawPage
      if (typeof body?.status !== 'number' || typeof body.html !== 'string') throw new Error('unexpected answer')
      return body
    } catch (e) {
      console.error(`telegram embed relay (${region}) failed for ${channel}/${msgId}, fetching here:`, (e as Error).message)
      return fallback(channel, msgId)
    }
  }
}

export type ImageOptions = { fetcher?: typeof fetch; embed?: EmbedSource }

/** The image links on a Telegram embed page: photos (each of an album's) and video thumbnails, in order. */
export function telegramImageLinks(html: string): ImageLink[] {
  // deno-lint-ignore no-explicit-any
  const { document } = parseHTML(html) as unknown as { document: any }
  const out: ImageLink[] = []
  for (const el of document.querySelectorAll('.tgme_widget_message_photo_wrap, .tgme_widget_message_video_thumb')) {
    const url = (el.getAttribute('style') ?? '').match(/background-image:url\('(https:\/\/[^']+)'\)/)?.[1]
    // telesco.pe and telegram-cdn.org serve post media; anything else (an emoji image) is not the post's
    if (!url || !/^https:\/\/[^/]+\.(telesco\.pe|telegram-cdn\.org)\//.test(url) || out.some((o) => o.url === url)) continue
    out.push({ url, kind: el.classList.contains('tgme_widget_message_video_thumb') ? 'video' : 'photo' })
  }
  return out
}

/** A pbs.twimg.com/media/ photo at the "medium" size (≤1200 px); other links (video thumbnails) unchanged. */
export function xImageLink(url: string): string {
  const u = new URL(url)
  if (u.host !== 'pbs.twimg.com' || !u.pathname.startsWith('/media/') || u.search) return url
  const format = u.pathname.match(/\.(jpe?g|png|webp)$/)?.[1]
  if (!format) return url
  return `https://pbs.twimg.com${u.pathname.replace(/\.(jpe?g|png|webp)$/, '')}?format=${format === 'jpeg' ? 'jpg' : format}&name=medium`
}

/** The links of a post's images (at most MAX_IMAGES): for Telegram, read from its embed page now. */
export async function postImageLinks(post: PostRef, opts: ImageOptions = {}): Promise<ImageLink[]> {
  if (post.source === 'x') {
    return post.media.slice(0, MAX_IMAGES).map((url) => ({ url: xImageLink(url), kind: /video_thumb\//.test(url) ? 'video' : 'photo' }))
  }
  const page = await (opts.embed ?? directEmbed(opts.fetcher))(post.username, post.msg_id)
  if (page.status !== 200) throw new Error(`t.me/${post.username}/${post.msg_id}: HTTP ${page.status}`)
  return telegramImageLinks(page.html).slice(0, MAX_IMAGES)
}

/**
 * A post's images, downloaded (at most MAX_IMAGES). An image that fails (gone, too big, not an image) is left out;
 * the reason goes to `skipped`. Throws only when the post's links can't be read (Telegram's embed page).
 */
export async function getPostImages(post: PostRef, opts: ImageOptions = {}): Promise<{ images: PostImage[]; skipped: string[] }> {
  const fetcher = opts.fetcher ?? fetch
  const links = await postImageLinks(post, opts)
  const got = await Promise.all(links.map(async (link): Promise<PostImage | string> => {
    try {
      const res = await fetchRetry(link.url, { headers: { 'User-Agent': UA } }, { fetcher })
      if (!res.ok) {
        await res.body?.cancel()
        return `HTTP ${res.status}`
      }
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (!(TYPES as readonly string[]).includes(type)) {
        await res.body?.cancel()
        return `not an image (${type || 'no content-type'})`
      }
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (bytes.length > MAX_BYTES) return `too big (${bytes.length} bytes)`
      return { ...link, media_type: type as ImageType, data: base64(bytes) }
    } catch (e) {
      return (e as Error).message
    }
  }))
  return {
    images: got.filter((g): g is PostImage => typeof g !== 'string'),
    skipped: got.flatMap((g, i) => (typeof g === 'string' ? [`${links[i].url.slice(0, 60)}…: ${g}`] : [])),
  }
}

function base64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}
