// MCP tool get_post_images: a Telegram or X post's images, returned as images the model can look at (charts, quote
// screens, tables of stocks), on request and one post at a time. Feeds only say a post has them (has_media, images).
// How images are found and fetched: ../_shared/images.ts.

import type { McpServer } from 'npm:@modelcontextprotocol/server@2.4.0'
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.119.0'
import { z } from 'npm:zod@4.6.7'
import { type EmbedSource, getPostImages, MAX_IMAGES, parsePostRef, type PostRef, relayEmbeds } from '../_shared/images.ts'
import { step } from './timing.ts'

// Telegram embed pages come through telegram-ingest's relay in TG_REGION (Seoul), as preview pages do (./telegram.ts):
// this function runs in Mumbai, where Telegram hides some channels. The image files come straight from the CDN.
const TG_REGION = Deno.env.get('TG_REGION') || null
const embed: EmbedSource | undefined = TG_REGION && Deno.env.get('SB_REGION') !== TG_REGION
  ? relayEmbeds(Deno.env.get('SUPABASE_URL')!, Deno.env.get('INGEST_SECRET')!, TG_REGION)
  : undefined

const text = (data: unknown) => ({ type: 'text' as const, text: JSON.stringify(data, null, 1) })

export function registerImageTools(server: McpServer, supabase: SupabaseClient) {
  server.registerTool(
    'get_post_images',
    {
      title: '게시물 이미지 보기',
      description:
        'The images of one Telegram or X post, returned as images to look at: charts, quote screens, tables of stocks, ' +
        `news screenshots (at most ${MAX_IMAGES}; a video gives its thumbnail). Use it for a post marked has_media ` +
        '(Telegram) or with images (X) when its text alone doesn\'t say what it shows. Pass the post\'s link from ' +
        'get_telegram_feed, search_telegram or get_x_feed. X posts must be collected; Telegram posts can be from any ' +
        'public channel.',
      inputSchema: z.object({
        post: z.string().min(1).describe('the post\'s link: https://t.me/<channel>/<id> or https://x.com/<account>/status/<id>'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ post }) => {
      const parsed = parsePostRef(post)
      if (!parsed) {
        return { content: [text({ post, error: 'not a post link (pass https://t.me/<channel>/<id> or https://x.com/<account>/status/<id>)' })] }
      }
      let ref: PostRef
      let link: string
      if (parsed.source === 'x') {
        const { data } = await step('img_x_post', supabase.from('x_posts').select('username, url, media').eq('id', parsed.id).maybeSingle())
        if (!data) return { content: [text({ post, error: 'this X post is not collected (only collected accounts\' posts can be read)' })] }
        ref = { source: 'x', media: data.media ?? [] }
        link = data.url
      } else {
        ref = parsed
        link = `https://t.me/${parsed.username}/${parsed.msg_id}`
      }
      let got: Awaited<ReturnType<typeof getPostImages>>
      try {
        got = await step('img_fetch', getPostImages(ref, { embed }))
      } catch (e) {
        return { content: [text({ post: link, error: `could not read the post: ${(e as Error).message}` })] }
      }
      const { images, skipped } = got
      return {
        content: [
          text({
            post: link,
            images: images.length,
            ...(images.some((i) => i.kind === 'video') ? { kinds: images.map((i) => i.kind) } : {}),
            ...(skipped.length ? { skipped } : {}),
            ...(!images.length && !skipped.length ? { note: 'this post has no images' } : {}),
          }),
          ...images.map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.media_type })),
        ],
      }
    },
  )
}
