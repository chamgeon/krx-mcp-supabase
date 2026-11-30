// When a polled source (a Telegram channel, a YouTube channel) counts as failing. Its row keeps `poll_errors` (bad
// polls in a row, 0 after a good one) and `last_polled_at`. Shared so the rule is the same everywhere: one upstream
// hiccup isn't a failing source (log 2026-11-27: YouTube's feed 503s), and a dead one isn't polled every 5 minutes.

// Failing after this many bad polls in a row: polled at most once per FAILING_RETRY_MS, and its failures alert
export const FAILING_AFTER = 3
export const FAILING_RETRY_MS = 3600_000

export type PollState = { poll_errors: number; last_polled_at: string | null }

export const isFailing = (s: PollState) => s.poll_errors >= FAILING_AFTER

/** Whether a source is polled this run: always unless it is failing, and then once an hour. */
export function isDue(s: PollState, now = Date.now()): boolean {
  return !isFailing(s) || !s.last_polled_at || now - Date.parse(s.last_polled_at) > FAILING_RETRY_MS
}
