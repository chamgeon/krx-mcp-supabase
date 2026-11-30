// Unit tests for the poll loop's early stops. No network, no database: sync is a stub.
// Run from the repo root: deno task test

import { assertEquals } from 'jsr:@std/assert@1.0.19'
import type { SyncResult } from '../_shared/telegram.ts'
import { OUTAGE_AFTER, POLL_CONCURRENCY, pollChannels } from './polling.ts'

const ok = (channel: string): SyncResult => ({ channel, ok: true, new_posts: 0, pages: 1 })
const down = (channel: string): SyncResult => ({ channel, ok: false, new_posts: 0, pages: 1, error: 'no answer in 10 s', unreachable: true })
const broken = (channel: string): SyncResult => ({ channel, ok: false, new_posts: 0, pages: 1, error: 'no posts parsed' })
const ALL = ['a', 'b', 'c', 'd', 'e']

Deno.test('pollChannels: polls every channel when nothing goes wrong', async () => {
  const out = await pollChannels(ALL, async (c) => ok(c), { deadline: Infinity })
  assertEquals([out.results.length, out.not_polled, out.stopped], [5, [], undefined])
})

Deno.test('pollChannels: stops after OUTAGE_AFTER unreachable channels in a row; the rest are not polled', async () => {
  const asked: string[] = []
  const out = await pollChannels(ALL, async (c) => (asked.push(c), down(c)), { deadline: Infinity })
  assertEquals(asked, ALL.slice(0, OUTAGE_AFTER))
  assertEquals(out.not_polled, ALL.slice(OUTAGE_AFTER))
  assertEquals(out.stopped?.reason, 'unreachable')
})

Deno.test('pollChannels: one unreachable channel, or a broken one, does not stop the loop', async () => {
  const plan: Record<string, (c: string) => SyncResult> = { a: down, b: ok, c: down, d: broken, e: down }
  const out = await pollChannels(ALL, async (c) => plan[c](c), { deadline: Infinity })
  assertEquals([out.results.length, out.stopped], [5, undefined])
})

Deno.test('pollChannels: no channel starts after the deadline', async () => {
  let t = 0
  const out = await pollChannels(ALL, async (c) => (t += 25_000, ok(c)), { deadline: 60_000, now: () => t })
  assertEquals(out.results.map((r) => r.channel), ['a', 'b', 'c']) // started at 0, 25 and 50 s
  assertEquals(out.not_polled, ['d', 'e'])
  assertEquals(out.stopped?.reason, 'deadline')
})

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

Deno.test('pollChannels: several channels at a time; every channel once; never more in flight than asked', async () => {
  const many = Array.from({ length: 12 }, (_, i) => `ch${i}`)
  let inFlight = 0, most = 0
  const t0 = performance.now()
  const out = await pollChannels(many, async (c) => {
    most = Math.max(most, ++inFlight)
    await wait(30)
    inFlight--
    return ok(c)
  }, { deadline: Infinity, concurrency: POLL_CONCURRENCY })
  const ms = performance.now() - t0
  assertEquals([out.results.length, new Set(out.results.map((r) => r.channel)).size, most, out.stopped], [12, 12, POLL_CONCURRENCY, undefined])
  assertEquals(ms < 12 * 30, true) // 3 rounds of 30 ms, not 12
})

Deno.test('pollChannels: in parallel, an outage still stops the loop; channels already started finish', async () => {
  const asked: string[] = []
  const out = await pollChannels(ALL, async (c) => (asked.push(c), await wait(10), down(c)), { deadline: Infinity, concurrency: 2 })
  assertEquals(out.stopped?.reason, 'unreachable')
  // a fails (1 in a row) while b is in flight, so c starts; b fails (2): nothing new starts, c finishes
  assertEquals(asked, ['a', 'b', 'c'])
  assertEquals(out.not_polled, ['d', 'e'])
})

Deno.test('pollChannels: with a pause between a worker\'s channels, each channel is polled once and nothing else', async () => {
  // 11-30 16:05: a worker found a channel left, paused, and by then the others had taken them: it polled "undefined"
  for (const n of [1, 3, 5, 9, 12]) {
    const list = Array.from({ length: n }, (_, i) => `ch${i}`)
    const asked: unknown[] = []
    const out = await pollChannels(list, async (c) => (asked.push(c), await wait(1), ok(c)), {
      deadline: Infinity, pauseMs: 15, concurrency: POLL_CONCURRENCY,
    })
    assertEquals([...asked].sort(), [...list].sort(), `${n} channels`)
    assertEquals([out.results.length, out.not_polled, out.stopped], [n, [], undefined])
  }
})
