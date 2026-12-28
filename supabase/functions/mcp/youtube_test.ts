// Unit tests for finding a YouTube channel from what people paste, and reading transcripts in parts. No network. Run from the repo root: deno task test

import { assert, assertEquals } from 'jsr:@std/assert@1.0.19'
import { clock, resolveChannel, type Segment, transcriptMatches, transcriptPart, videoIdOf } from './youtube.ts'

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
