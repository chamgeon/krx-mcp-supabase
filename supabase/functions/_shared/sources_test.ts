// Unit tests for the failing-source rule and the run deadline. Run from the repo root: deno task test

import { assertEquals } from 'jsr:@std/assert@1.0.19'
import { FAILING_AFTER, FAILING_RETRY_MS, isDue, isFailing } from './sources.ts'
import { deadline } from './deadline.ts'

Deno.test('isDue: a source is failing only after FAILING_AFTER bad polls in a row, then polled hourly', () => {
  const now = Date.parse('2026-11-30T07:00:00Z')
  const ago = (ms: number) => new Date(now - ms).toISOString()
  assertEquals(isDue({ poll_errors: FAILING_AFTER - 1, last_polled_at: ago(60_000) }, now), true)
  assertEquals(isDue({ poll_errors: FAILING_AFTER, last_polled_at: ago(60_000) }, now), false)
  assertEquals(isDue({ poll_errors: FAILING_AFTER, last_polled_at: ago(FAILING_RETRY_MS + 1) }, now), true)
  assertEquals(isDue({ poll_errors: 9, last_polled_at: null }, now), true)
  assertEquals([isFailing({ poll_errors: 2, last_polled_at: null }), isFailing({ poll_errors: 3, last_polled_at: null })], [false, true])
})

Deno.test('deadline: passed once its time is up; left never below 0', () => {
  const past = deadline(1000, Date.now() - 2000)
  assertEquals([past.passed(), past.left(), past.elapsed() >= 2000], [true, 0, true])
  const future = deadline(60_000)
  assertEquals([future.passed(), future.left() > 59_000], [false, true])
})
