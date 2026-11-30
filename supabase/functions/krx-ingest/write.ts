// Which KRX days to load, and writing one into daily_prices (krx-ingest). Apart from index.ts so tests can run them.

import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.119.0'
import type { PriceRow } from './parse.ts'

export const WRITE_ROWS = 1000 // rows per request

/**
 * Upserts a day's rows, WRITE_ROWS a request. A day's first load that fails part-way is removed again, so the day stays
 * KIS's (provisional) and the next run retries it, instead of a third of a day counting as final: trading_days counts
 * whatever is stored, and a final day is never fetched again (log 2026-11-30). A day already loaded keeps its rows:
 * those written are the same day's numbers again. Throws on any failure.
 */
export async function writeDay(supabase: SupabaseClient, dayIso: string, rows: PriceRow[]): Promise<void> {
  const { data: had, error: hErr } = await supabase.from('trading_days').select('row_count').eq('bas_dd', dayIso).maybeSingle()
  if (hErr) throw new Error(hErr.message)
  const firstLoad = !had?.row_count
  for (let i = 0; i < rows.length; i += WRITE_ROWS) {
    const { error } = await supabase.from('daily_prices').upsert(rows.slice(i, i + WRITE_ROWS), { onConflict: 'bas_dd,isu_cd' })
    if (!error) continue
    if (!firstLoad || !i) throw new Error(`upsert ${dayIso}: ${error.message}`)
    const { error: delErr } = await supabase.from('daily_prices').delete().eq('bas_dd', dayIso)
    throw new Error(
      `upsert ${dayIso} failed after ${i} of ${rows.length} rows: ${error.message}; ` +
        (delErr ? `removing them failed too (${delErr.message}): the day is short` : 'removed them, retried next run'),
    )
  }
}

export type RecentDays = {
  complete: Set<string> // YYYYMMDD: KRX's, with a full stock list (fullDays)
  known: Set<string> // YYYYMMDD: any data, KRX's or KIS's
  latestFinal: string | null // YYYYMMDD: KRX's latest day
}

/**
 * A scheduled run's days, newest first: the weekdays of the 7 days before `today` (a UTC-midnight Date for the KST
 * date) without complete KRX data. Not today: KRX publishes a day the next morning. A weekday with no data at all is
 * a holiday once KRX has published a later day (no KIS snapshot and a later KRX day: two sources agree).
 */
export function defaultTargets(today: Date, days: RecentDays): string[] {
  const targets: string[] = []
  for (let back = 1; back <= 7; back++) {
    const d = new Date(today.getTime() - back * 86400000)
    const day = d.toISOString().slice(0, 10).replace(/-/g, '')
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6 || days.complete.has(day)) continue
    if (!days.known.has(day) && days.latestFinal && days.latestFinal > day) continue
    targets.push(day)
  }
  return targets
}
