// Unit tests for X handles, the search and its posts → rows. No network.
// Run from the repo root: deno task test

import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@1.0.19'
import { accountName, alertWorthy, authorProfile, DOWN_ALERT_AFTER, toRow, type XItem, XquikDown, xquikPosts } from './x.ts'

Deno.test('accountName normalizes the ways people paste an account', () => {
  for (const s of ['@CharlieBilello', 'charliebilello', 'x.com/charliebilello', 'https://twitter.com/charliebilello/status/1', 'https://www.x.com/@charliebilello']) {
    assertEquals(accountName(s), 'charliebilello', s)
  }
  assertEquals(accountName('a_very_long_handle_name'), null) // over 15 characters
  assertEquals(accountName('no-dashes'), null)
  assertEquals(accountName(''), null)
})

const post = (over: Partial<XItem> = {}): XItem => ({
  id: '2123635272340689146',
  type: 'tweet',
  text: 'US IPO issuance has surged to $261 billion in 2026. https://t.co/swtJNGE6Mn',
  url: 'https://x.com/charliebilello/status/2123635272340689146',
  lang: 'en',
  createdAt: 'Fri Nov 20 04:31:18 +0000 2026',
  media: [{ type: 'photo', mediaUrl: 'https://pbs.twimg.com/media/HXim8wcXcAAcvgv.png' }],
  entities: { urls: [{ expanded_url: 'https://example.com/a' }, { expanded_url: 'https://example.com/a' }] },
  author: { id: '1413027896', username: 'charliebilello', name: 'Charlie Bilello' },
  ...over,
})

Deno.test('toRow: a post becomes a row: time, text without its trailing media link, images, links, no counts', () => {
  // The posts carry engagement counts; they aren't kept (log 2026-12-15)
  const r = toRow({ ...post(), viewCount: 15004, likeCount: 80, retweetCount: 12, replyCount: 20 } as XItem)!
  assertEquals([r.id, r.username, r.ts], ['2123635272340689146', 'charliebilello', '2026-11-20T04:31:18.000Z'])
  assertEquals(r.text, 'US IPO issuance has surged to $261 billion in 2026.')
  assertEquals([r.media, r.links], [['https://pbs.twimg.com/media/HXim8wcXcAAcvgv.png'], ['https://example.com/a']])
  assertEquals([r.is_reply, r.quoted_text], [false, null])
  assertEquals(['views', 'likes', 'reposts', 'replies'].filter((k) => k in r), [])
})

Deno.test('toRow: retweets and records without an id, time or author are dropped; long posts use their full text', () => {
  assertEquals(toRow(post({ isRetweet: true })), null)
  assertEquals(toRow(post({ type: 'retweet' })), null)
  assertEquals(toRow(post({ id: undefined })), null)
  assertEquals(toRow(post({ createdAt: 'not a date' })), null)
  assertEquals(toRow(post({ author: null })), null)
  assertEquals(toRow(post({ text: 'cut…', noteTweet: { text: 'the whole long post' } }))!.text, 'the whole long post')
  const q = toRow(post({ isReply: true, quoted_tweet: { id: '1', text: ' Silver tripled ' }, quotedTweetPermalink: { expandedUrl: 'https://x.com/charliebilello/status/1' } }))!
  assertEquals([q.is_reply, q.quoted_text, q.quoted_url], [true, 'Silver tripled', 'https://x.com/charliebilello/status/1'])
})

const REAL = new URL('./fixtures/x_charliebilello.json', import.meta.url)
const real = (() => {
  try {
    return JSON.parse(Deno.readTextFileSync(REAL)) as XItem[]
  } catch {
    return null
  }
})()
Deno.test({
  name: 'toRow on a real answer (@charliebilello, 2026-11-20, retweets included): only his own posts, all with text and time',
  ignore: !real, // gitignored fixture (third-party data)
  fn: () => {
    const rows = real!.map(toRow).filter((r) => r !== null)
    assertEquals(rows.length, real!.filter((i) => !i.isRetweet).length)
    assertEquals(rows.length, 8) // 7 posts and 1 quote-reply; the 12 retweets dropped
    for (const r of rows) assert(r!.username === 'charliebilello' && r!.text && r!.ts.startsWith('2026-'), JSON.stringify(r))
    assert(rows.some((r) => r!.media.length), 'charts come as image URLs')
  },
})

Deno.test('authorProfile: id, name, bio, followers, verified; only the fields present, so a missing bio erases nothing', () => {
  assertEquals(authorProfile({ id: '1413027896', username: 'charliebilello', name: 'Charlie Bilello', description: ' Chief Market Strategist ', followers: 875737, isBlueVerified: true }), {
    x_user_id: '1413027896', name: 'Charlie Bilello', description: 'Chief Market Strategist', followers: 875737, verified: true,
  })
  assertEquals(authorProfile({ username: 'x', name: 'X' }), { name: 'X' })
  assertEquals(authorProfile({ username: 'x', description: '', verified: false }), { description: null, verified: false })
})

// A fake search: answers the pages in order and keeps the requests
function fakeSearch(...pages: unknown[]) {
  const asked: { url: URL; key: string | null }[] = []
  const fetcher = ((url: string, init: RequestInit) => {
    asked.push({ url: new URL(url), key: new Headers(init.headers).get('x-api-key') })
    const p = pages[asked.length - 1]
    return Promise.resolve(p instanceof Response ? p : Response.json(p))
  }) as unknown as typeof fetch
  return { asked, source: xquikPosts('key', fetcher) }
}
const REQ = { handles: ['a', 'b'], limit: 300, sinceTime: new Date('2026-12-28T00:00:00.900Z') }

Deno.test('xquikPosts: one search for all handles, no retweets, from a time; follows the pages, also an empty one', async () => {
  const { asked, source } = fakeSearch(
    { tweets: [{ id: '3' }], has_next_page: true, next_cursor: 'c1' },
    { tweets: [], has_next_page: true, next_cursor: 'c2' },
    { tweets: [{ id: '2' }], has_next_page: false, next_cursor: '' },
  )
  assertEquals((await source(REQ)).map((t) => t.id), ['3', '2'])
  assertEquals(asked.map((a) => a.url.searchParams.get('cursor')), [null, 'c1', 'c2'])
  for (const a of asked) {
    assertEquals([a.key, a.url.searchParams.get('q'), a.url.searchParams.get('queryType'), a.url.searchParams.get('limit')],
      ['key', '(from:a OR from:b) -filter:retweets since_time:1798416000', 'Latest', '300'])
  }
})

Deno.test('xquikPosts: stops at the limit; without a time there is none in the query', async () => {
  const { asked, source } = fakeSearch({ tweets: [{ id: '3' }, { id: '2' }], has_next_page: true, next_cursor: 'c1' })
  assertEquals((await source({ handles: ['a'], limit: 2 })).length, 2)
  assertEquals([asked.length, asked[0].url.searchParams.get('q')], [1, '(from:a) -filter:retweets'])
})

Deno.test('xquikPosts: a failed page fails the search; out of credits says so; odd answers and a stuck cursor throw', async () => {
  const first = { tweets: [{ id: '3' }], has_next_page: true, next_cursor: 'c1' }
  await assertRejects(() => fakeSearch(first, new Response('busy', { status: 503 })).source(REQ), Error, 'xquik: HTTP 503: busy')
  await assertRejects(() => fakeSearch(new Response('{}', { status: 402 })).source(REQ), Error, 'out of credits')
  await assertRejects(() => fakeSearch(new Response('<html>')).source(REQ), Error, 'not JSON')
  await assertRejects(() => fakeSearch({ error: 'x' }).source(REQ), Error, 'no list of posts')
  await assertRejects(() => fakeSearch(first, first).source(REQ), Error, 'no new cursor')
})

Deno.test('xquikPosts: a 5xx or no answer is XquikDown; an error we can fix is not', async () => {
  const failure = (source: ReturnType<typeof xquikPosts>) => source(REQ).then(() => null, (e) => e)
  assertEquals(await failure(fakeSearch(new Response('busy', { status: 503 })).source) instanceof XquikDown, true)
  const noAnswer = (() => Promise.reject(new DOMException('timed out', 'TimeoutError'))) as unknown as typeof fetch
  assertEquals(await failure(xquikPosts('key', noAnswer)) instanceof XquikDown, true)
  for (const status of [401, 402]) {
    const e = await failure(fakeSearch(new Response('{}', { status })).source)
    assertEquals([e instanceof Error, e instanceof XquikDown], [true, false])
  }
})

Deno.test('alertWorthy: Xquik down only after 12 polls in a row; any other failure at once', () => {
  const down = (n: number, over = {}) => ({ error: 'x: xquik: HTTP 503', down_polls: n, backfilled: [], ...over })
  assertEquals([alertWorthy(down(1)), alertWorthy(down(DOWN_ALERT_AFTER - 1)), alertWorthy(down(DOWN_ALERT_AFTER))], [false, false, true])
  assertEquals(alertWorthy({ error: 'x: xquik: HTTP 402: out of credits', backfilled: [] }), true)
  assertEquals(alertWorthy(down(1, { gate: { error: 'gate: HTTP 401' } })), true)
  assertEquals(alertWorthy(down(1, { gate: { gated: 3, failed: 0 } })), false)
  assertEquals(alertWorthy(down(1, { backfilled: [{ account: 'a', ok: false, posts: 0, error: 'x' }] })), true)
  assertEquals(alertWorthy(null), true) // the run threw, or its answer isn't JSON
})
