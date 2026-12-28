// Unit tests for what a transcript record leads to. No network. Run from the repo root: deno task test

import { assertEquals } from 'jsr:@std/assert@1.0.19'
import { GIVE_UP_AFTER_MS, outcomeOf, RETRY_MINUTES } from './transcripts.ts'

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
