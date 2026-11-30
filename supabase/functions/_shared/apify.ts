// Runs an Apify actor synchronously and returns its dataset items: x-ingest (xquik/x-tweet-scraper) and
// youtube-ingest (apihq/youtube-transcript-scraper). One attempt only: a retry would start (and pay for) a second
// actor run, and the next scheduled run, 5 minutes later, asks again anyway.

import { fetchRetry } from './fetch.ts'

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
