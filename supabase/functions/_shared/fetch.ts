// One way to call an upstream: a timeout on every attempt, a network error (no HTTP answer) tried again after a
// pause, and, when asked, a 5xx too. Used for t.me pages, YouTube feeds, KIS and Apify. Each caller still decides
// what an answer means (KIS's rate limit is in its body, t.me's redirect is its status).
//
// Why shared: each source had its own loop, and their gaps differed (YouTube's feed had no timeout: a hung connection
// would have used a whole run; one 503 counted as a channel failure until 11-27). Log 2026-11-30.

export type RetryOptions = {
  attempts?: number // in all (default 2)
  timeoutMs?: number // per attempt (default 10 s)
  pauseMs?: number | number[] // before each retry; an array gives each one its own, the last one repeats
  retry5xx?: boolean // a 5xx answer is tried again too (default: returned as it is)
  label?: string // names the upstream in a NetworkError ("t.me/s/channel")
  fetcher?: typeof fetch
  onRetry?: (why: string, attempt: number) => void
}

/** No HTTP answer on any attempt (a connection error or a timeout). */
export class NetworkError extends Error {
  override name = 'NetworkError'
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * fetch(url, init) with a timeout per attempt and retries. Returns the last answer, whatever its status (a 5xx only
 * once its retries are used up, with retry5xx). Throws a NetworkError when no attempt got an answer: "<label>: no
 * answer in N s (k attempts)" for timeouts, else the last error's message.
 */
export async function fetchRetry(url: string, init: RequestInit = {}, opts: RetryOptions = {}): Promise<Response> {
  const { attempts = 2, timeoutMs = 10_000, pauseMs = 1_000, retry5xx = false, label = new URL(url).host } = opts
  const fetcher = opts.fetcher ?? fetch
  const pause = (i: number) => Array.isArray(pauseMs) ? pauseMs[Math.min(i, pauseMs.length - 1)] ?? 0 : pauseMs
  for (let attempt = 1; ; attempt++) {
    let why: string
    try {
      const res = await fetcher(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
      if (!(retry5xx && res.status >= 500) || attempt >= attempts) return res
      await res.body?.cancel()
      why = `HTTP ${res.status}`
    } catch (e) {
      const err = e as Error
      const timedOut = err.name === 'TimeoutError'
      if (attempt >= attempts) {
        throw new NetworkError(timedOut ? `${label}: no answer in ${timeoutMs / 1000} s (${attempts} attempts)` : err.message)
      }
      why = timedOut ? `no answer in ${timeoutMs / 1000} s` : err.message
    }
    opts.onRetry?.(why, attempt)
    await sleep(pause(attempt - 1))
  }
}
