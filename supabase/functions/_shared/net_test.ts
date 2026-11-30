// Unit tests for net.ts: readable errors, fetchRetry, the Apify call (no network). Run from the repo root: deno task test

import { assertEquals, assertRejects } from 'jsr:@std/assert@1.0.19'
import { fetchRetry, NetworkError, readableError, runActor } from './net.ts'

// The start of the page Cloudflare returned for an upsert on 2026-11-18 (telegram-ingest, insidertracking)
const CLOUDFLARE_520 = `<!DOCTYPE html>
<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->
<!--[if gt IE 8]><!--> <html class="no-js" lang="en-US"> <!--<![endif]-->
<head>
<title>supabase.co | 520: Web server is returning an unknown error</title>
<meta charset="UTF-8" />
</head>
<body><div id="cf-wrapper">…</div></body></html>`

Deno.test('readableError: an HTML error page becomes its title, after the message prefix', () => {
  assertEquals(
    readableError(`update posts: ${CLOUDFLARE_520}`),
    'update posts: HTML error page (supabase.co | 520: Web server is returning an unknown error)',
  )
})

Deno.test('readableError: a page cut off before its title, and one without a prefix', () => {
  assertEquals(readableError('save posts: <!DOCTYPE html>\n<!--[if lt IE 7]> <html cla'), 'save posts: HTML error page (no title)')
  assertEquals(readableError('<html><title>502 Bad\n  Gateway</title></html>'), 'HTML error page (502 Bad Gateway)')
})

Deno.test('readableError: URLs lose their query string, so the cause after them survives', () => {
  const codes = Array.from({ length: 30 }, (_, i) => `FID_COND_MRKT_DIV_CODE_${i + 1}=J&FID_INPUT_ISCD_${i + 1}=0101${i}0`).join('&')
  assertEquals(
    readableError(`error sending request from 10.32.33.59:49000 for https://openapi.koreainvestment.com:9443/uapi/x/intstock-multprice?${codes} (openapi.koreainvestment.com:9443): client error (SendRequest): connection reset`),
    'error sending request from 10.32.33.59:49000 for https://openapi.koreainvestment.com:9443/uapi/x/intstock-multprice?… (openapi.koreainvestment.com:9443): client error (SendRequest): connection reset',
  )
  assertEquals(readableError('see https://t.me/s/channel for details'), 'see https://t.me/s/channel for details')
})

Deno.test('readableError: other messages are unchanged', () => {
  for (const m of ['KIS FHKST11300006: HTTP 500 EGW00201 초당 거래건수를 초과하였습니다', 'refused snapshot: 40% missing', '']) {
    assertEquals(readableError(m), m)
  }
  assertEquals(readableError('bad value <htmlish>'), 'bad value <htmlish>') // not "<html " or "<html>"
})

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
