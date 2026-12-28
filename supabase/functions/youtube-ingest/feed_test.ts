// Unit tests for YouTube feed parsing and its retries. No network. Run from the repo root: deno task test

import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@1.0.19'
import { NetworkError } from '../_shared/net.ts'
import { FEED_ATTEMPTS, fetchFeed, parseFeed } from './feed.ts'

// Trimmed copy of youtube.com/feeds/videos.xml (only the parts parseFeed reads), with a Short and a broken entry
const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>시황맨TV</title>
 <published>2019-02-19T00:19:57+00:00</published>
 <entry>
  <yt:videoId>QhyMssYKyL4</yt:videoId>
  <title>모닝 브리핑. 미 증시 &amp; 앤트로픽 &quot;시가&quot;</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=QhyMssYKyL4"/>
  <published>2026-11-19T21:36:00+00:00</published>
  <media:group><media:title>ignored</media:title><media:description>설명 &#54620;&#xAE00; 줄</media:description></media:group>
 </entry>
 <entry>
  <yt:videoId>shortAAAAAA</yt:videoId>
  <title>a Short</title>
  <link rel="alternate" href="https://www.youtube.com/shorts/shortAAAAAA"/>
  <published>2026-11-19T22:00:00+00:00</published>
 </entry>
 <entry>
  <yt:videoId>bad</yt:videoId>
  <title>broken id</title>
  <published>2026-11-19T22:00:00+00:00</published>
 </entry>
</feed>`

Deno.test('parseFeed: channel title, entries with decoded text, Shorts flagged, broken entries skipped', () => {
  const f = parseFeed(FEED)
  assertEquals(f.title, '시황맨TV')
  assertEquals(f.entries.map((e) => [e.video_id, e.short]), [['QhyMssYKyL4', false], ['shortAAAAAA', true]])
  const [e] = f.entries
  assertEquals(e.title, '모닝 브리핑. 미 증시 & 앤트로픽 "시가"')
  assertEquals(e.description, '설명 한글 줄')
  assertEquals(e.published_at, '2026-11-19T21:36:00.000Z')
})

const REAL = new URL('../_shared/fixtures/yt_feed_UC_JJ_NhRqPKcIOj5Ko3W_3w.xml', import.meta.url)
const realFeed = (() => {
  try {
    return Deno.readTextFileSync(REAL)
  } catch {
    return null
  }
})()
Deno.test({
  name: 'parseFeed: the real feed (오선의 미국 증시 라이브, 2026-11-20) has 15 entries with ids, titles and times',
  ignore: !realFeed, // gitignored fixture (third-party data): copy a feed there to run this
  fn: () => {
    const f = parseFeed(realFeed!)
    assertEquals(f.title, '오선의 미국 증시 라이브')
    assertEquals(f.entries.length, 15)
    for (const e of f.entries) {
      assert(/^[A-Za-z0-9_-]{11}$/.test(e.video_id) && e.title && !isNaN(Date.parse(e.published_at)), JSON.stringify(e))
    }
  },
})

// A fetch that answers from a list in turn (a status, or 'down' for a network error) and counts its calls
function scripted(answers: (number | 'down')[]) {
  const calls = { n: 0 }
  const fetcher = (() => {
    const a = answers[Math.min(calls.n++, answers.length - 1)]
    if (a === 'down') return Promise.reject(new TypeError('error sending request: connection reset'))
    return Promise.resolve(new Response(a === 200 ? FEED : 'Service Unavailable', { status: a }))
  }) as unknown as typeof fetch
  return { fetcher, calls }
}

Deno.test('fetchFeed: a 5xx or network error is tried again, up to FEED_ATTEMPTS; a 4xx is not', async () => {
  let s = scripted([503, 'down', 200])
  assertEquals((await fetchFeed('UCx', s.fetcher, 0)).title, '시황맨TV')
  assertEquals(s.calls.n, 3)

  s = scripted([503])
  await assertRejects(() => fetchFeed('UCx', s.fetcher, 0), Error, `feed UCx: HTTP 503 (${FEED_ATTEMPTS} tries)`)
  assertEquals(s.calls.n, FEED_ATTEMPTS)

  s = scripted(['down'])
  await assertRejects(() => fetchFeed('UCx', s.fetcher, 0), NetworkError, 'connection reset')
  assertEquals(s.calls.n, FEED_ATTEMPTS)

  s = scripted([404])
  await assertRejects(() => fetchFeed('UCx', s.fetcher, 0), Error, 'feed UCx: HTTP 404')
  assertEquals(s.calls.n, 1)
})
