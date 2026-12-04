import { assertEquals } from 'jsr:@std/assert@1.0.19'
import {
  directEmbed, getPostImages, MAX_IMAGES, parsePostRef, postImageLinks, relayEmbeds, telegramImageLinks, xImageLink,
} from './images.ts'

// Real embed pages (fixtures/, saved by `deno task fixtures embed`): gitignored (third-party data, public repo), so
// without them the tests that read them are skipped, not failed.
const fixture = (name: string) => Deno.readTextFileSync(new URL(`./fixtures/${name}`, import.meta.url))
const HAVE_EMBEDS = ['tme_embed_stockbot_9212.html', 'tme_embed_insidertracking_70854.html'].every((f) => {
  try {
    return Deno.statSync(new URL(`./fixtures/${f}`, import.meta.url)).isFile
  } catch {
    return false
  }
})
if (!HAVE_EMBEDS) console.warn('embed fixtures missing: real-page tests skipped (run: deno task fixtures embed)')
const embedTest = (name: string, fn: () => void | Promise<void>) => Deno.test({ name, ignore: !HAVE_EMBEDS, fn })

embedTest('telegramImageLinks: every photo of an album; a video\'s thumbnail; not the emoji images', () => {
  const album = telegramImageLinks(fixture('tme_embed_stockbot_9212.html'))
  assertEquals(album.length, 3)
  assertEquals(album.map((l) => l.kind), ['photo', 'photo', 'photo'])
  for (const l of album) assertEquals(/^https:\/\/cdn\d\.telesco\.pe\/file\/.+\.jpg$/.test(l.url), true, l.url)
  const video = telegramImageLinks(fixture('tme_embed_insidertracking_70854.html')) // has a flag emoji image too
  assertEquals(video.map((l) => l.kind), ['video'])
  assertEquals(video[0].url.startsWith('https://cdn5.telesco.pe/file/'), true)
})

Deno.test('telegramImageLinks: a page without media has no links', () => {
  assertEquals(telegramImageLinks('<html><body>no media</body></html>'), [])
})

Deno.test('xImageLink: photos at the medium size; video thumbnails and sized links unchanged', () => {
  assertEquals(xImageLink('https://pbs.twimg.com/media/HYqFyfqW0AAfEuP.jpg'), 'https://pbs.twimg.com/media/HYqFyfqW0AAfEuP?format=jpg&name=medium')
  assertEquals(xImageLink('https://pbs.twimg.com/media/HYqFyfqW0AAfEuP.png'), 'https://pbs.twimg.com/media/HYqFyfqW0AAfEuP?format=png&name=medium')
  for (const u of [
    'https://pbs.twimg.com/amplify_video_thumb/2125530987623055360/img/abc.jpg',
    'https://pbs.twimg.com/media/HYqFyfqW0AAfEuP?format=jpg&name=small',
  ]) assertEquals(xImageLink(u), u)
})

embedTest('postImageLinks: Telegram reads the post\'s embed page; X uses its stored links; at most MAX_IMAGES', async () => {
  const calls: string[] = []
  const web = ((url: string) => {
    calls.push(url)
    return Promise.resolve(new Response(fixture('tme_embed_stockbot_9212.html')))
  }) as unknown as typeof fetch
  assertEquals((await postImageLinks({ source: 'telegram', username: 'stockbot', msg_id: 9212 }, { fetcher: web })).length, 3)
  assertEquals(calls, ['https://t.me/stockbot/9212?embed=1&mode=tme'])
  const media = Array.from({ length: 6 }, (_, i) => `https://pbs.twimg.com/media/img${i}.jpg`)
  media[1] = 'https://pbs.twimg.com/tweet_video_thumb/abc.jpg'
  const x = await postImageLinks({ source: 'x', media }, { fetcher: web })
  assertEquals(x.length, MAX_IMAGES)
  assertEquals(x.map((l) => l.kind), ['photo', 'video', 'photo', 'photo'])
  assertEquals(calls.length, 1) // X needs no page
})

Deno.test('getPostImages: downloads as base64; a failed, oversized or non-image link is skipped with a reason', async () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
  const web = ((url: string) => {
    if (url.includes('ok')) return Promise.resolve(new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } }))
    if (url.includes('gone')) return Promise.resolve(new Response('', { status: 404 }))
    if (url.includes('big')) return Promise.resolve(new Response(new Uint8Array(4_000_000), { headers: { 'content-type': 'image/png' } }))
    return Promise.resolve(new Response('<html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }))
  }) as unknown as typeof fetch
  const media = ['ok', 'gone', 'big', 'html'].map((s) => `https://example.com/${s}.jpg`)
  const r = await getPostImages({ source: 'x', media }, { fetcher: web })
  assertEquals(r.images.length, 1)
  assertEquals(r.images[0].media_type, 'image/jpeg')
  assertEquals(r.images[0].data, btoa(String.fromCharCode(...jpeg)))
  assertEquals(r.skipped.map((s) => s.split(': ').at(-1)), ['HTTP 404', 'too big (4000000 bytes)', 'not an image (text/html)'])
})

Deno.test('parsePostRef: t.me links and channel/id for Telegram; status links and long ids for X; else null', () => {
  const tg = { source: 'telegram' as const, username: 'stockbot', msg_id: 9212 }
  for (const s of ['https://t.me/stockbot/9212', 't.me/s/stockbot/9212', 'https://t.me/StockBot/9212?single', '@stockbot/9212', 'stockbot/9212', 'telegram.me/stockbot/9212']) {
    assertEquals(parsePostRef(s), tg, s)
  }
  const x = { source: 'x' as const, id: '2128660880120303865' }
  for (const s of ['https://x.com/KobeissiLetter/status/2128660880120303865', 'twitter.com/a_b/status/2128660880120303865?s=20', 'mobile.x.com/x/status/2128660880120303865/photo/1', '2128660880120303865']) {
    assertEquals(parsePostRef(s), x, s)
  }
  for (const s of ['https://t.me/stockbot', 'stockbot', '123', 'https://example.com/a/1', 'ab/12']) assertEquals(parsePostRef(s), null, s)
})

embedTest('embed pages: a non-200 page is an error; the relay is used, and a failed relay falls back to a direct fetch', async () => {
  const redirect = ((_: string) => Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://t.me/x' } }))) as unknown as typeof fetch
  assertEquals((await directEmbed(redirect)('stockbot', 1)).status, 302)
  let error = ''
  await postImageLinks({ source: 'telegram', username: 'stockbot', msg_id: 1 }, { fetcher: redirect }).catch((e) => error = e.message)
  assertEquals(error, 't.me/stockbot/1: HTTP 302')

  const html = fixture('tme_embed_stockbot_9212.html')
  const real = globalThis.fetch
  const asked: string[] = []
  try {
    globalThis.fetch = ((url: string, init: RequestInit) => {
      asked.push(`${url} ${(init.headers as Record<string, string>)['x-region']}`)
      return Promise.resolve(url.includes('9212') ? Response.json({ status: 200, html }) : new Response('down', { status: 503 }))
    }) as unknown as typeof fetch
    const fallback = (_c: string, id: number) => Promise.resolve({ status: 200, html: id === 7 ? html : '' })
    const embed = relayEmbeds('https://sb.test', 'secret', 'ap-northeast-2', fallback)
    assertEquals((await postImageLinks({ source: 'telegram', username: 'stockbot', msg_id: 9212 }, { embed })).length, 3)
    assertEquals(asked, ['https://sb.test/functions/v1/telegram-ingest?embed=stockbot/9212 ap-northeast-2'])
    assertEquals((await postImageLinks({ source: 'telegram', username: 'stockbot', msg_id: 7 }, { embed })).length, 3) // relay 503: fetched here
  } finally {
    globalThis.fetch = real
  }
})
