// Unit tests for YouTube feed parsing, which videos are stored, and what a transcript record leads to. No network.
// Run from the repo root: deno task test

import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@1.0.19'
import {
  clock, embeddedJson, fetchFeed, FEED_ATTEMPTS, type FeedEntry, GIVE_UP_AFTER_MS, guessLanguage, outcomeOf, parseFeed, parseVideosPage, parseWatchPage, resolveChannel, RETRY_MINUTES, videoIdOf,
  type Segment, transcriptMatches, transcriptPart,
} from './youtube.ts'
import { NetworkError } from './net.ts'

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

const REAL = new URL('./fixtures/yt_feed_UC_JJ_NhRqPKcIOj5Ko3W_3w.xml', import.meta.url)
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

Deno.test('guessLanguage: Hangul titles ko, kana ja, others en; an empty feed stays ko', () => {
  const feed = (title: string | null, titles: string[]) => ({ title, entries: titles.map((t) => ({ title: t } as FeedEntry)) })
  assertEquals(guessLanguage(parseFeed(FEED)), 'ko')
  assertEquals(guessLanguage(feed('CNN', ['Nvidia lawyer contradicted CEO', 'Trump’s AI low', '한국 특파원 리포트'])), 'en')
  assertEquals(guessLanguage(feed('Some Channel', ['오늘의 시황', '미 증시 마감', 'FOMC live'])), 'ko')
  assertEquals(guessLanguage(feed('テレ東BIZ', ['日経平均が反発', 'NY市場ニュース'])), 'ja')
  assertEquals(guessLanguage(feed(null, [])), 'ko')
})

const NOW = Date.UTC(2026, 10, 20, 6)
const pending = (attempts: number, hoursAgo = 1) => ({
  video_id: 'vvvvvvvvvvv',
  channel_id: 'UC',
  published_at: new Date(NOW - hoursAgo * 3600_000).toISOString(),
  attempts,
  language: 'ko',
})

Deno.test('outcomeOf: a transcript in the asked language is taken, segments joined', () => {
  const o = outcomeOf(pending(0), {
    success: true,
    video_id: 'vvvvvvvvvvv',
    language: 'ko',
    is_auto_generated: true,
    transcript: [{ text: '오늘 코스피는\n1.4% 상승', start: 0.4, duration: 3 }, { text: '  ', start: 3, duration: 1 }, { text: '코스닥은 3.3%', start: 4, duration: 2 }],
    metadata: { duration_seconds: 245 },
  }, NOW)
  assertEquals(o.status, 'ok')
  if (o.status !== 'ok') return
  assertEquals([o.transcript, o.lang, o.auto, o.duration], ['오늘 코스피는 1.4% 상승 코스닥은 3.3%', 'ko', true, 245])
})

Deno.test('outcomeOf: no transcript yet is retried with a growing pause, given up on after 48 h', () => {
  const noCaptions = { success: false, video_id: 'vvvvvvvvvvv', code: 'NO_TRANSCRIPT', error: 'none yet' }
  for (const [attempts, wait] of [[0, RETRY_MINUTES[0]], [2, RETRY_MINUTES[2]], [99, RETRY_MINUTES.at(-1)!]]) {
    const o = outcomeOf(pending(attempts), noCaptions, NOW)
    assertEquals(o.status, 'pending')
    if (o.status === 'pending') assertEquals(Date.parse(o.next_attempt_at!) - NOW, wait * 60_000)
  }
  const old = outcomeOf(pending(5, GIVE_UP_AFTER_MS / 3600_000 + 1), noCaptions, NOW)
  assertEquals([old.status, old.status !== 'ok' && old.error], ['none', 'NO_TRANSCRIPT: none yet'])
})

Deno.test('outcomeOf: another language is not taken; a bad id fails for good; a missing record waits', () => {
  const english = outcomeOf(pending(0), { success: true, video_id: 'vvvvvvvvvvv', language: 'en', transcript: [{ text: 'hi', start: 0, duration: 1 }] }, NOW)
  assertEquals([english.status, english.status !== 'ok' && english.error], ['pending', 'only a en transcript, not ko'])
  const bad = outcomeOf(pending(0), { success: false, video_id: 'vvvvvvvvvvv', code: 'VALIDATION_FAILED', error: 'must be 11 characters' }, NOW)
  assertEquals(bad.status, 'failed')
  assertEquals(outcomeOf(pending(0), undefined, NOW).status, 'pending')
})

// ---- reading transcripts in parts ----

// 5 minutes, a segment every 15 s, 20 characters each
const SEGS: Segment[] = Array.from({ length: 20 }, (_, i) => ({ start: i * 15 + 0.4, duration: 14, text: `구간${String(i).padStart(2, '0')} 텍스트입니다 ...` }))

Deno.test('clock: m:ss, and h:mm:ss past an hour', () => {
  assertEquals([clock(0), clock(75.9), clock(3725)], ['0:00', '1:15', '1:02:05'])
})

Deno.test('transcriptPart: parts cut at a segment, a [m:ss] marker each minute, next_from until the end', () => {
  const p1 = transcriptPart(SEGS, 0, 200)
  assert(p1.text.startsWith('[0:00] 구간00'), p1.text)
  assert(p1.text.length <= 200 && p1.next_from !== null)
  // the next part starts where the first stopped, and the parts together are the whole transcript, once each
  const parts = [p1.text]
  let from: number | null = p1.next_from
  while (from !== null) {
    const p = transcriptPart(SEGS, from, 200)
    parts.push(p.text)
    from = p.next_from
  }
  const all = parts.join(' ')
  for (let i = 0; i < 20; i++) assertEquals(all.split(`구간${String(i).padStart(2, '0')}`).length - 1, 1, `segment ${i}`)
  assertEquals((all.match(/\[\d+:\d\d\]/g) ?? []).length >= 5, true) // one marker per minute at least
  // from a time: starts at the first segment at or after it; past the end: nothing
  assert(transcriptPart(SEGS, 120, 6000).text.startsWith('[2:00] 구간08'))
  assertEquals(transcriptPart(SEGS, 999, 6000).from, null)
  // one segment longer than max_chars still comes back (never an empty part)
  assertEquals(transcriptPart([{ start: 0, duration: 1, text: 'x'.repeat(50) }], 0, 10).text, '[0:00] ' + 'x'.repeat(50))
})

Deno.test('transcriptMatches: excerpts with the time they start at; spacing ignored; overlapping hits merged', () => {
  const segs: Segment[] = [
    { start: 0, duration: 5, text: '오늘 시황입니다' },
    { start: 65, duration: 5, text: '엔트 로픽 상장 이야기' },
    { start: 70, duration: 5, text: '엔트로픽 다시' },
    { start: 300, duration: 5, text: '마지막으로 엔트로픽' },
  ]
  const m = transcriptMatches(segs, '엔트로픽', 8, 3)
  assertEquals(m.map((x) => x.time), ['1:05', '1:10', '5:00'])
  assert(m[0].excerpt.includes('엔트 로픽'), m[0].excerpt)
  assertEquals(transcriptMatches(segs, '엔트로픽', 8, 200).length, 1) // one wide excerpt covers all three
  assertEquals(transcriptMatches(segs, '없는말'), [])
})

Deno.test('resolveChannel: ids and links directly, @handles from the channel page, unknown ones null', async () => {
  const id = 'UC_JJ_NhRqPKcIOj5Ko3W_3w'
  const calls: string[] = []
  const page = ((url: string) => {
    calls.push(url)
    return Promise.resolve(url.endsWith('/@missing')
      ? new Response('not found', { status: 404 })
      : new Response(`<html><link rel="canonical" href="https://www.youtube.com/channel/${id}"></html>`))
  }) as unknown as typeof fetch
  for (const s of [id, `https://www.youtube.com/channel/${id}`, `youtube.com/channel/${id}/videos`]) {
    assertEquals(await resolveChannel(s, page), id, s)
  }
  assertEquals(calls, []) // no lookup needed
  for (const s of ['@futuresnow', 'https://www.youtube.com/@futuresnow', 'm.youtube.com/@futuresnow/videos', '@기릿의주식노트']) {
    assertEquals(await resolveChannel(s, page), id, s)
  }
  assertEquals(calls.at(-1), `https://www.youtube.com/@${encodeURIComponent('기릿의주식노트')}`)
  assertEquals(await resolveChannel('@missing', page), null)
  assertEquals(await resolveChannel('just some words', page), null)
})

Deno.test('videoIdOf: watch, youtu.be, shorts, live and embed links; not channel links or bare words', () => {
  const v = 'QhyMssYKyL4'
  for (const s of [
    `https://www.youtube.com/watch?v=${v}`, `youtube.com/watch?feature=share&v=${v}&t=42s`, `m.youtube.com/watch?v=${v}`,
    `https://youtu.be/${v}?si=abc`, `https://www.youtube.com/shorts/${v}`, `youtube.com/live/${v}`, `youtube.com/embed/${v}`,
  ]) assertEquals(videoIdOf(s), v, s)
  for (const s of ['@futuresnow', 'https://www.youtube.com/channel/UC_JJ_NhRqPKcIOj5Ko3W_3w', v, `youtube.com/watch?v=${v}x`]) {
    assertEquals(videoIdOf(s), null, s)
  }
})

Deno.test('resolveChannel: a video link goes through oEmbed to the channel\'s @handle, then its page', async () => {
  const id = 'UC_JJ_NhRqPKcIOj5Ko3W_3w'
  const calls: string[] = []
  const web = ((url: string) => {
    calls.push(url)
    if (url.includes('/oembed')) {
      if (url.includes('missingVid0')) return Promise.resolve(new Response('Not Found', { status: 404 }))
      const author = url.includes('byIdVideo00') ? `https://www.youtube.com/channel/${id}` : 'https://www.youtube.com/@blueoak1004'
      return Promise.resolve(Response.json({ author_name: '시황맨TV', author_url: author }))
    }
    return Promise.resolve(new Response(`<html><link rel="canonical" href="https://www.youtube.com/channel/${id}"></html>`))
  }) as unknown as typeof fetch
  assertEquals(await resolveChannel('https://youtu.be/QhyMssYKyL4?si=x', web), id)
  assertEquals(calls, [
    `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=QhyMssYKyL4')}`,
    'https://www.youtube.com/@blueoak1004',
  ])
  calls.length = 0
  assertEquals(await resolveChannel('https://www.youtube.com/shorts/byIdVideo00', web), id)
  assertEquals(calls.length, 1) // author_url already names the channel id
  assertEquals(await resolveChannel('https://www.youtube.com/watch?v=missingVid0', web), null)
})

// ---- Pages (the hourly sweep) ----

// Trimmed shapes of a channel's /videos page and a watch page: only the parts the parsers read, with what's around
// them on the real pages (a script that goes on after the object, a string holding braces and quotes)
const VIDEOS_PAGE = `<html><script>var ytInitialData = {"contents":{"tabs":[{"richGridRenderer":{"contents":[
{"richItemRenderer":{"content":{"lockupViewModel":{"contentId":"newVideoAAA","contentType":"LOCKUP_CONTENT_TYPE_VIDEO","title":"a } \\" brace"}}}},
{"richItemRenderer":{"content":{"lockupViewModel":{"contentId":"PLplaylist1","contentType":"LOCKUP_CONTENT_TYPE_PLAYLIST"}}}},
{"richItemRenderer":{"content":{"lockupViewModel":{"contentId":"oldVideoBBB","contentType":"LOCKUP_CONTENT_TYPE_VIDEO"}}}},
{"richItemRenderer":{"content":{"videoRenderer":{"videoId":"legacyCCCCC"}}}},
{"richItemRenderer":{"content":{"lockupViewModel":{"contentId":"newVideoAAA","contentType":"LOCKUP_CONTENT_TYPE_VIDEO"}}}}
]}}]}};var other = {"x":1};</script></html>`

const watchPage = (over: Record<string, unknown> = {}) =>
  `<script>var ytInitialPlayerResponse = ${JSON.stringify({
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: 'newVideoAAA', channelId: 'UCw8pcmyPWGSik7bjJpeINlA', title: '"어제 급락했는데.." 월요일', shortDescription: 'ETF\n설명', ...over },
    microformat: { playerMicroformatRenderer: { publishDate: '2026-12-25T00:13:24-08:00', uploadDate: '2026-12-25T00:13:24-08:00' } },
  })};var meta = document.createElement('meta');</script>`

Deno.test('embeddedJson: the object assigned in a script, by braces outside strings; null when absent or broken', () => {
  assertEquals(embeddedJson('<script>var a = {"s":"} {","n":{"m":[1]}};var b = {};</script>', 'a'), { s: '} {', n: { m: [1] } })
  assertEquals(embeddedJson('<script>var b = {}</script>', 'a'), null)
  assertEquals(embeddedJson('<script>var a = {"cut":</script>', 'a'), null)
})

Deno.test('parseVideosPage: video ids newest first, playlists left out, the old layout too, no repeats; null without page data', () => {
  assertEquals(parseVideosPage(VIDEOS_PAGE), ['newVideoAAA', 'oldVideoBBB', 'legacyCCCCC'])
  assertEquals(parseVideosPage('<html>Before you continue to YouTube</html>'), null)
  assertEquals(parseVideosPage('<script>var ytInitialData = {"contents":{}};</script>'), [])
})

Deno.test('parseWatchPage: id, channel, original title, description, exact upload time; null without the player data', () => {
  assertEquals(parseWatchPage(watchPage()), {
    video_id: 'newVideoAAA',
    channel_id: 'UCw8pcmyPWGSik7bjJpeINlA',
    title: '"어제 급락했는데.." 월요일',
    description: 'ETF\n설명',
    published_at: '2026-12-25T08:13:24.000Z',
    upcoming: false,
  })
  assertEquals(parseWatchPage(watchPage({ isUpcoming: true }))?.upcoming, true)
  assertEquals(parseWatchPage('<html>no player</html>'), null)
})

const fixture = (name: string) => {
  try {
    return Deno.readTextFileSync(new URL(`./fixtures/${name}`, import.meta.url))
  } catch {
    return null
  }
}
const realVideos = fixture('yt_videos_UCw8pcmyPWGSik7bjJpeINlA.html')
const realWatch = fixture('yt_watch_5C5M3n3H9fw.html')
Deno.test({
  name: 'parseVideosPage / parseWatchPage: the real pages (기릿의 주식노트, 2026-12-27)',
  ignore: !realVideos || !realWatch, // gitignored fixtures (third-party data): save the two pages there to run this
  fn: () => {
    const ids = parseVideosPage(realVideos!)!
    assertEquals(ids.length, 30)
    assertEquals(ids[0], '5C5M3n3H9fw')
    const w = parseWatchPage(realWatch!)!
    assertEquals([w.video_id, w.channel_id, w.published_at, w.upcoming], ['5C5M3n3H9fw', 'UCw8pcmyPWGSik7bjJpeINlA', '2026-12-25T08:13:24.000Z', false])
    assert(/\p{Script=Hangul}/u.test(w.title)) // the original title, not a translation
  },
})
