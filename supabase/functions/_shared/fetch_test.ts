// Unit tests for fetchRetry (no network: a scripted fetcher). Run from the repo root: deno task test

import { assertEquals, assertRejects } from 'jsr:@std/assert@1.0.19'
import { fetchRetry, NetworkError } from './fetch.ts'

// Answers from a list in turn: a status, 'down' (a network error) or 'hang' (no answer until aborted)
function scripted(answers: (number | 'down' | 'hang')[]) {
  const calls = { n: 0 }
  const fetcher = ((_url: string, init?: RequestInit) => {
    const a = answers[Math.min(calls.n++, answers.length - 1)]
    if (a === 'down') return Promise.reject(new TypeError('error sending request: connection reset'))
    if (a === 'hang') {
      return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))
    }
    return Promise.resolve(new Response(`status ${a}`, { status: a }))
  }) as unknown as typeof fetch
  return { fetcher, calls }
}
const fast = { pauseMs: 0, timeoutMs: 50 }

Deno.test('fetchRetry: a network error is tried again; the answer after it is returned', async () => {
  const s = scripted(['down', 200])
  const retries: string[] = []
  const res = await fetchRetry('https://example.com/x', {}, { ...fast, fetcher: s.fetcher, onRetry: (why) => retries.push(why) })
  assertEquals([res.status, await res.text(), s.calls.n], [200, 'status 200', 2])
  assertEquals(retries, ['error sending request: connection reset'])
})

Deno.test('fetchRetry: a 5xx is returned as it is, unless retry5xx; then the last one is returned', async () => {
  let s = scripted([503, 200])
  assertEquals([(await fetchRetry('https://example.com/x', {}, { ...fast, fetcher: s.fetcher })).status, s.calls.n], [503, 1])
  s = scripted([503, 502, 200])
  const res = await fetchRetry('https://example.com/x', {}, { ...fast, attempts: 3, retry5xx: true, fetcher: s.fetcher })
  assertEquals([res.status, s.calls.n], [200, 3])
  s = scripted([503])
  assertEquals((await fetchRetry('https://example.com/x', {}, { ...fast, attempts: 3, retry5xx: true, fetcher: s.fetcher })).status, 503)
  assertEquals(s.calls.n, 3)
  s = scripted([404, 200]) // a 4xx is an answer
  assertEquals((await fetchRetry('https://example.com/x', {}, { ...fast, retry5xx: true, fetcher: s.fetcher })).status, 404)
})

Deno.test('fetchRetry: no answer on any attempt is a NetworkError; a timeout says how long it waited', async () => {
  let s = scripted(['hang'])
  await assertRejects(
    () => fetchRetry('https://example.com/x', {}, { ...fast, attempts: 2, label: 't.me/s/test', fetcher: s.fetcher }),
    NetworkError,
    't.me/s/test: no answer in 0.05 s (2 attempts)',
  )
  assertEquals(s.calls.n, 2)
  s = scripted(['down'])
  await assertRejects(() => fetchRetry('https://example.com/x', {}, { ...fast, attempts: 3, fetcher: s.fetcher }), NetworkError, 'connection reset')
  assertEquals(s.calls.n, 3)
})

Deno.test('fetchRetry: pauses per retry from a list, the last one repeating', async () => {
  const s = scripted(['down', 'down', 'down', 200])
  const t0 = performance.now()
  await fetchRetry('https://example.com/x', {}, { ...fast, attempts: 4, pauseMs: [0, 30], fetcher: s.fetcher })
  const ms = performance.now() - t0
  assertEquals([s.calls.n, ms >= 55 && ms < 500], [4, true]) // 0 + 30 + 30
})
