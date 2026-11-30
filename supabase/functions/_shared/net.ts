// Calling upstreams (t.me, YouTube, KIS, Apify, Telegram's bot API) and reading their errors: one fetch with a
// timeout per try and retries, the Apify actor call, and error text fit for an alert. Merged from errors.ts, fetch.ts
// and apify.ts on 2026-11-30.

// ---- Readable errors ------------------------------------------------------------------------------------------------
//
// Error messages fit for an alert or a stored last_error.
//
// When a service in front of an API fails (Cloudflare in front of Supabase, a proxy in front of KIS), the client gets
// an HTML error page, and supabase-js passes its body on as the error message: a Telegram alert then shows the first
// lines of <!DOCTYPE html>… and nothing useful. The page's <title> says what happened
// ("supabase.co | 520: Web server is returning an unknown error"), so the HTML is replaced with it.

/**
 * `message` with an HTML error page in it replaced by the page's title, and URLs without their query strings (a long
 * query, like KIS's 30 stock codes, would push the cause past a stored error's length limit). Other text is unchanged.
 */
export function readableError(message: string): string {
  message = message.replace(/(https?:\/\/[^\s?"'<>]+)\?[^\s"'<>)]+/g, '$1?…')
  const at = message.search(/<!DOCTYPE html|<html[\s>]/i)
  if (at < 0) return message
  const title = message.slice(at).match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
  const what = title ? title.replace(/\s+/g, ' ').trim() : 'no title'
  return `${message.slice(0, at)}HTML error page (${what})`.trim()
}

// ---- fetch with a timeout and retries -------------------------------------------------------------------------------
//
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

// ---- Apify actors ---------------------------------------------------------------------------------------------------
//
// Runs an Apify actor synchronously and returns its dataset items: x-ingest (xquik/x-tweet-scraper) and
// youtube-ingest (apihq/youtube-transcript-scraper). One attempt only: a retry would start (and pay for) a second
// actor run, and the next scheduled run, 5 minutes later, asks again anyway.

export type ActorOptions = { timeoutS: number; fetcher?: typeof fetch }

/**
 * POSTs `input` to the actor's run-sync-get-dataset-items endpoint. The actor gets `timeoutS` to finish; our request
 * waits 10 s longer. Throws "apify: …" on an error answer (402: the account is out of credit or over its plan's
 * limit, said in words since it stops both sources until someone acts), a body that isn't a list, or no answer.
 */
export async function runActor<T>(token: string, actor: string, input: unknown, opts: ActorOptions): Promise<T[]> {
  const url = `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?timeout=${opts.timeoutS}`
  let res: Response
  try {
    res = await fetchRetry(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }, { attempts: 1, timeoutMs: (opts.timeoutS + 10) * 1000, label: `apify ${actor}`, fetcher: opts.fetcher })
  } catch (e) {
    throw new Error(`apify: ${(e as Error).message}`)
  }
  const body = await res.text()
  if (res.status === 402) throw new Error(`apify: HTTP 402: out of credit or over the plan's limit: ${body.slice(0, 200)}`)
  if (!res.ok) throw new Error(`apify: HTTP ${res.status}: ${body.slice(0, 200)}`)
  let items: unknown
  try {
    items = JSON.parse(body)
  } catch {
    throw new Error(`apify: unexpected answer (not JSON): ${body.slice(0, 100)}`)
  }
  if (!Array.isArray(items)) throw new Error('apify: unexpected answer (not a list of records)')
  return items as T[]
}
