// A run's time budget. An Edge Function is stopped 150 s after it started (log 2026-11-21: a stopped run records
// nothing itself; ops.ts sweepKilled marks it later), so each step that can take long (a slow upstream, an Apify run of
// up to 110 s) asks first whether there is time left, and work it skips is done by the next run, 5 minutes later.

export const RUN_LIMIT_MS = 150_000

export type Deadline = { at: number; passed: () => boolean; left: () => number; elapsed: () => number }

/** A deadline `ms` after `start` (default: now). */
export function deadline(ms: number, start = Date.now()): Deadline {
  const at = start + ms
  return {
    at,
    passed: () => Date.now() >= at,
    left: () => Math.max(0, at - Date.now()),
    elapsed: () => Date.now() - start,
  }
}
