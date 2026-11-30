// The poll loop: POLL_CONCURRENCY channels at a time (one after another until 11-30: ~1–1.7 s a channel, so ~35
// channels would have reached the deadline every run; the app allows 50), with two ways to stop early so a run ends
// well inside the 150 s Edge Function limit, with time left for the gate.
//
// - Telegram unreachable: OUTAGE_AFTER channels in a row (in the order they finish) with no answer at all
//   (PageNetworkError) means t.me is down from here, not that those channels are broken. On 2026-11-21 at 15:35 KST
//   every page fetch timed out; each channel took ~21 s (10 s timeout, 1 s pause, 10 s again) and the run was killed by
//   the limit during the 7th channel, so it never recorded what happened. Now that run stops after ~21–43 s.
// - The deadline: no channel starts after POLL_DEADLINE_MS (a normal run polls all channels in a few seconds).
//
// Channels not polled are left as they are (no poll error counted), and the next run starts with them, since channels
// are polled oldest last_polled_at first. Channels already started when the loop stops still finish.

import type { SyncResult } from '../_shared/telegram.ts'

export const OUTAGE_AFTER = 2
export const POLL_DEADLINE_MS = 60_000
// Channels in flight at once: each fetches its own pages (t.me/s/<channel>), with a pause between its own requests
export const POLL_CONCURRENCY = 4

export type PollStop = { reason: 'unreachable' | 'deadline'; message: string }
export type PollOutcome = { results: SyncResult[]; not_polled: string[]; stopped?: PollStop }

export async function pollChannels(
  channels: string[],
  sync: (channel: string) => Promise<SyncResult>,
  opts: { deadline: number; pauseMs?: number; now?: () => number; concurrency?: number },
): Promise<PollOutcome> {
  const now = opts.now ?? Date.now
  const results: SyncResult[] = [] // in the order they finished
  let next = 0
  let unreachableRun = 0
  let stopped: PollStop | undefined

  async function worker() {
    let first = true
    while (!stopped) {
      if (now() >= opts.deadline) {
        stopped = { reason: 'deadline', message: `poll stopped at the ${POLL_DEADLINE_MS / 1000} s deadline` }
        return
      }
      // Take the channel before the pause: taken after it, the others could have taken the last ones meanwhile, and
      // this worker read past the end of the list (11-30 16:05: polls of a channel "undefined", and its alerts)
      const i = next++
      if (i >= channels.length) return
      if (!first && opts.pauseMs) await new Promise((r) => setTimeout(r, opts.pauseMs))
      first = false
      if (stopped) return // taken but not polled: in not_polled
      const r = await sync(channels[i])
      results.push(r)
      unreachableRun = r.unreachable ? unreachableRun + 1 : 0
      if (unreachableRun >= OUTAGE_AFTER && !stopped) {
        stopped = {
          reason: 'unreachable',
          message: `t.me unreachable: ${unreachableRun} channels in a row gave no answer (last: ${r.error ?? 'unknown'})`,
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 1, channels.length)) }, worker))

  const polled = new Set(results.map((r) => r.channel))
  const not_polled = channels.filter((c) => !polled.has(c))
  return { results, not_polled, ...(stopped ? { stopped } : {}) }
}
