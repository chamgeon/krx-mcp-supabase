// Unit tests for reading a channel's /videos page. No network. Run from the repo root: deno task test

import { assert, assertEquals } from 'jsr:@std/assert@1.0.19'
import { agoMs, parseVideosPage } from './pages.ts'

// Trimmed shape of a channel's /videos page: only the parts the parser reads, with what's around them on the real page (a script that goes on after the object, a string holding braces and quotes)
const VIDEOS_PAGE = `<html><script>var ytInitialData = {"contents":{"tabs":[{"richGridRenderer":{"contents":[
{"richItemRenderer":{"content":{"lockupViewModel":{"contentId":"newVideoAAA","contentType":"LOCKUP_CONTENT_TYPE_VIDEO","metadata":{"lockupMetadataViewModel":{"title":{"content":"3일 전 } \\" brace"},"metadata":{"contentMetadataViewModel":{"metadataRows":[{"metadataParts":[{"text":{"content":"3.5만"}},{"text":{"content":"2시간 전"}}]}]}}}}}}}},
{"richItemRenderer":{"content":{"lockupViewModel":{"contentId":"PLplaylist1","contentType":"LOCKUP_CONTENT_TYPE_PLAYLIST"}}}},
{"richItemRenderer":{"content":{"lockupViewModel":{"contentId":"oldVideoBBB","contentType":"LOCKUP_CONTENT_TYPE_VIDEO"}}}},
{"richItemRenderer":{"content":{"videoRenderer":{"videoId":"legacyCCCCC","title":{"runs":[{"text":"legacy"}]},"publishedTimeText":{"simpleText":"1 day ago"}}}}},
{"richItemRenderer":{"content":{"lockupViewModel":{"contentId":"newVideoAAA","contentType":"LOCKUP_CONTENT_TYPE_VIDEO"}}}}
]}}]}};var other = {"x":1};</script></html>`

Deno.test('parseVideosPage: videos newest first with title and age (null: not out yet), playlists left out, the old layout too, no repeats; null without page data', () => {
  assertEquals(parseVideosPage(VIDEOS_PAGE), [
    { video_id: 'newVideoAAA', title: '3일 전 } " brace', ago_ms: 2 * 3600_000 },
    { video_id: 'oldVideoBBB', title: '', ago_ms: null },
    { video_id: 'legacyCCCCC', title: 'legacy', ago_ms: 86400_000 },
  ])
  assertEquals(parseVideosPage('<html>Before you continue to YouTube</html>'), null)
  assertEquals(parseVideosPage('<script>var ytInitialData = {"contents":{}};</script>'), [])
})

Deno.test('agoMs: Korean and English ages; null for anything else', () => {
  const H = 3600_000
  assertEquals(['30초 전', '5분 전', '3시간 전', '1일 전', '2주 전', '1개월 전', '1년 전'].map(agoMs), [30_000, 300_000, 3 * H, 24 * H, 336 * H, 720 * H, 8760 * H])
  assertEquals(['1 minute ago', '3 hours ago', 'Streamed 2 days ago', '스트리밍 시간: 4시간 전'].map(agoMs), [60_000, 3 * H, 48 * H, 4 * H])
  assertEquals(['3.5만', '1.2K views', 'Premieres 12/30/26, 9:00 PM', ''].map(agoMs), [null, null, null, null])
})

const fixture = (name: string) => {
  try {
    return Deno.readTextFileSync(new URL(`../_shared/fixtures/${name}`, import.meta.url))
  } catch {
    return null
  }
}
const realVideos = fixture('yt_videos_UCw8pcmyPWGSik7bjJpeINlA.html')
Deno.test({
  name: 'parseVideosPage: the real page (기릿의 주식노트, 2026-12-27)',
  ignore: !realVideos, // gitignored fixture (third-party data): save the page there to run this
  fn: () => {
    const videos = parseVideosPage(realVideos!)!
    assertEquals([videos.length, videos[0].video_id, videos[0].ago_ms], [30, '5C5M3n3H9fw', 86400_000])
    assert(videos.every((v) => v.ago_ms !== null && v.title))
    assert(/\p{Script=Hangul}/u.test(videos[0].title)) // the original title, not a translation
  },
})
