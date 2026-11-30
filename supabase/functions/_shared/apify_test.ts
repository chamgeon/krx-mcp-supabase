// Unit tests for runActor (no network). Run from the repo root: deno task test

import { assertEquals, assertRejects } from 'jsr:@std/assert@1.0.19'
import { runActor } from './apify.ts'

const answering = (status: number, body: string) => {
  const asked: { url: string; init?: RequestInit }[] = []
  const fetcher = ((url: string, init?: RequestInit) => {
    asked.push({ url, init })
    return Promise.resolve(new Response(body, { status }))
  }) as unknown as typeof fetch
  return { fetcher, asked }
}

Deno.test('runActor: posts the input to the run-sync endpoint, once, and returns the items', async () => {
  const a = answering(201, '[{"id":1},{"id":2}]')
  const items = await runActor<{ id: number }>('tok', 'me~actor', { q: 1 }, { timeoutS: 30, fetcher: a.fetcher })
  assertEquals(items.map((i) => i.id), [1, 2])
  assertEquals(a.asked.length, 1)
  assertEquals(a.asked[0].url, 'https://api.apify.com/v2/acts/me~actor/run-sync-get-dataset-items?timeout=30')
  assertEquals([a.asked[0].init?.method, a.asked[0].init?.body], ['POST', '{"q":1}'])
  assertEquals(new Headers(a.asked[0].init?.headers).get('authorization'), 'Bearer tok')
})

Deno.test('runActor: error answers say what happened; 402 names the credit; no retry', async () => {
  let a = answering(402, '{"error":{"type":"not-enough-usage-to-run-paid-actor"}}')
  await assertRejects(() => runActor('t', 'a~b', {}, { timeoutS: 1, fetcher: a.fetcher }), Error, 'apify: HTTP 402: out of credit')
  assertEquals(a.asked.length, 1)
  a = answering(502, 'Bad Gateway')
  await assertRejects(() => runActor('t', 'a~b', {}, { timeoutS: 1, fetcher: a.fetcher }), Error, 'apify: HTTP 502: Bad Gateway')
  assertEquals(a.asked.length, 1)
  a = answering(200, '{"items":[]}')
  await assertRejects(() => runActor('t', 'a~b', {}, { timeoutS: 1, fetcher: a.fetcher }), Error, 'not a list of records')
  a = answering(200, '<html>')
  await assertRejects(() => runActor('t', 'a~b', {}, { timeoutS: 1, fetcher: a.fetcher }), Error, 'not JSON')
  const down = (() => Promise.reject(new TypeError('dns error'))) as unknown as typeof fetch
  await assertRejects(() => runActor('t', 'a~b', {}, { timeoutS: 1, fetcher: down }), Error, 'apify: dns error')
})
