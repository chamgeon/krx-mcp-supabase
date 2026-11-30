// Unit tests for which days a scheduled krx-ingest run loads. Run from the repo root: deno task test
// (writeDay itself is tested against the local database: supabase/tests/db_test.ts)

import { assertEquals } from 'jsr:@std/assert@1.0.19'
import { defaultTargets } from './write.ts'

const MON = new Date('2026-11-30T00:00:00Z') // Monday 11-30 (KST date)
const days = (complete: string[], kisOnly: string[] = []) => ({
  complete: new Set(complete),
  known: new Set([...complete, ...kisOnly]),
  latestFinal: complete.sort().at(-1) ?? null,
})

Deno.test('defaultTargets: a normal morning loads yesterday only (never today, never weekends)', () => {
  // Tuesday 12-01 at 08:00: Monday has KIS's snapshots, KRX hasn't loaded it yet
  const tue = new Date('2026-12-01T00:00:00Z')
  assertEquals(defaultTargets(tue, days(['20261124', '20261125', '20261126', '20261127'], ['20261130'])), ['20261130'])
  // Monday: Friday is loaded, the weekend is skipped: nothing to do
  assertEquals(defaultTargets(MON, days(['20261123', '20261124', '20261125', '20261126', '20261127'])), [])
})

Deno.test('defaultTargets: newest first; a short day is loaded again; a day KRX failed on is retried', () => {
  // 11-25 failed (KIS has it, KRX doesn't), 11-26 is short (not in complete), 11-27 fine
  assertEquals(defaultTargets(MON, days(['20261123', '20261124', '20261127'], ['20261125', '20261126'])), ['20261126', '20261125'])
})

Deno.test('defaultTargets: a holiday (no data at all, and KRX has a later day) is skipped; an unknown latest day is not', () => {
  // 11-25 had no trading: nothing has it, and KRX has 11-26 and 11-27
  assertEquals(defaultTargets(MON, days(['20261123', '20261124', '20261126', '20261127'])), [])
  // the newest days have no data yet (KIS down too): still asked for, nothing later says they were holidays
  assertEquals(defaultTargets(MON, days(['20261123', '20261124', '20261125'])), ['20261127', '20261126'])
})
