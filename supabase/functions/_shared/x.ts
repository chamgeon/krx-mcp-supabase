// X (Twitter) accounts: posts through Xquik's search API (unofficial; prepaid credits, $0.00015 per post returned, empty
// and failed searches free, checked 2026-12-28). Until 12-28 through its Apify actor, which stopped answering on
// Apify's free plan.
//
// A new account's latest BACKFILL_POSTS posts are fetched once; after that one search for all accounts asks for the
// posts after the newest one the last answer had, so no post is paid for twice. (So an edit made after a post was
// fetched isn't seen.) Retweets are left out in the search; posts, quotes and the author's own replies are kept.
//
// Used by x-ingest (scheduled polling) and the MCP tools (add an account). Tables: migrations/20261120000002_x.sql.

import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.119.0'
import { fetchRetry, readableError } from './net.ts'
import { deadline, kstTime, sendTelegram } from './ops.ts'

const SEARCH_URL = 'https://xquik.com/api/v1/x/tweets/search'
export const BACKFILL_POSTS = 20
// A cap on one poll, all accounts together, not a target: a poll returns only new posts (~46 a day for 5 accounts).
// The answer is newest first, so past the cap the oldest posts of a long gap are left out and never fetched. 300 is
// ~6 days; a poll that reaches it is in the summary (`capped`) and the 18:00 report.
export const POLL_LIMIT = 300
// For a whole search, all its pages (~6-13 s each)
const SEARCH_TIMEOUT_MS = 100_000
// No post from any account for this long alerts, once per this long (the longest quiet stretch 11-20..12-23: 16 h)
export const QUIET_ALERT_MS = 24 * 3600_000
// Polls failing in a row because Xquik is down or busy before it alerts: about an hour (alertWorthy)
export const DOWN_ALERT_AFTER = 12

/** Xquik gave no answer in time, or a 5xx: it's down or busy, and nothing on our side fixes it. */
export class XquikDown extends Error {}

/** "@CharlieBilello", "x.com/charliebilello", "https://twitter.com/charliebilello/status/1" → "charliebilello"; null if not a handle. */
export function accountName(input: string): string | null {
  const s = input.trim().replace(/^@/, '').replace(/^https?:\/\//, '').replace(/^(www\.|mobile\.)?(x|twitter)\.com\//, '').replace(/^@/, '')
  const name = s.split(/[/?#]/)[0]
  return /^[A-Za-z0-9_]{1,15}$/.test(name) ? name.toLowerCase() : null
}

/** One post from the search (the fields used here). */
export type XItem = {
  id?: string
  type?: string
  text?: string
  url?: string
  lang?: string
  createdAt?: string
  isRetweet?: boolean
  isReply?: boolean
  noteTweet?: { text?: string } | null
  quoted_tweet?: { id?: string; text?: string } | null
  quotedTweetPermalink?: { expandedUrl?: string } | null
  media?: { type?: string; mediaUrl?: string }[] | null
  entities?: { urls?: { expanded_url?: string; expandedUrl?: string }[] } | null
  author?: {
    id?: string
    username?: string
    name?: string
    description?: string | null
    followers?: number | null
    verified?: boolean
    isBlueVerified?: boolean
    isVerified?: boolean
  } | null
}

export type XPostRow = {
  id: string
  username: string
  ts: string
  text: string
  url: string
  lang: string | null
  is_reply: boolean
  quoted_text: string | null
  quoted_url: string | null
  media: string[]
  links: string[]
}

/** A record → a row, or null for what isn't kept: retweets, other authors' posts, records without an id or time. */
export function toRow(it: XItem): XPostRow | null {
  const username = it.author?.username?.toLowerCase()
  const ts = it.createdAt ? new Date(it.createdAt) : null
  if (!it.id || !/^\d{1,20}$/.test(it.id) || !username || !ts || isNaN(ts.getTime())) return null
  if (it.isRetweet || it.type === 'retweet') return null
  // Long posts (X Premium) carry their full text in noteTweet; t.co links to the post's own media are noise
  const text = (it.noteTweet?.text || it.text || '').replace(/\s*https:\/\/t\.co\/\w+\s*$/, '').trim()
  return {
    id: it.id,
    username,
    ts: ts.toISOString(),
    text,
    url: it.url || `https://x.com/${username}/status/${it.id}`,
    lang: it.lang ?? null,
    is_reply: !!it.isReply,
    quoted_text: it.quoted_tweet?.text?.trim() || null,
    quoted_url: it.quotedTweetPermalink?.expandedUrl || null,
    media: (it.media ?? []).flatMap((m) => (m.mediaUrl ? [m.mediaUrl] : [])),
    links: [...new Set((it.entities?.urls ?? []).flatMap((u) => {
      const href = u.expanded_url ?? u.expandedUrl
      return href && /^https?:/.test(href) ? [href] : []
    }))],
  }
}

export type XRequest = { handles: string[]; limit: number; sinceTime?: Date }
export type PostSource = (req: XRequest) => Promise<XItem[]>

/**
 * Searches the handles' newest posts, following the pages up to `limit` posts. Any failed page fails the whole
 * search (nothing is saved and the next run asks again): a part of the answer would move the poll point past the rest.
 */
export function xquikPosts(key: string, fetcher: typeof fetch = fetch): PostSource {
  return async ({ handles, limit, sinceTime }) => {
    const since = sinceTime ? ` since_time:${Math.floor(sinceTime.getTime() / 1000)}` : ''
    const query = { q: `(${handles.map((h) => `from:${h}`).join(' OR ')}) -filter:retweets${since}`, queryType: 'Latest', limit: String(limit) }
    const time = deadline(SEARCH_TIMEOUT_MS)
    const items: XItem[] = []
    let cursor = ''
    do {
      if (time.passed()) throw new XquikDown(`xquik: search not finished in ${SEARCH_TIMEOUT_MS / 1000} s (${items.length} posts read)`)
      const page = await searchPage(key, { ...query, ...(cursor ? { cursor } : {}) }, time.left(), fetcher)
      items.push(...page.tweets)
      if (page.has_next_page && (!page.next_cursor || page.next_cursor === cursor)) throw new Error('xquik: more pages, but no new cursor')
      cursor = page.has_next_page ? page.next_cursor! : ''
    } while (cursor && items.length < limit)
    return items
  }
}

type SearchPage = { tweets: XItem[]; has_next_page?: boolean; next_cursor?: string }

// One attempt: the next scheduled run, 5 minutes later, asks again anyway
async function searchPage(key: string, params: Record<string, string>, timeoutMs: number, fetcher: typeof fetch): Promise<SearchPage> {
  let res: Response, body: string
  try {
    res = await fetchRetry(`${SEARCH_URL}?${new URLSearchParams(params)}`, { headers: { 'x-api-key': key } }, { attempts: 1, timeoutMs, label: 'search', fetcher })
    body = await res.text()
  } catch (e) {
    throw new XquikDown(`xquik: ${(e as Error).message}`)
  }
  if (res.status === 402) throw new Error(`xquik: HTTP 402: out of credits, top up at xquik.com: ${body.slice(0, 200)}`)
  if (!res.ok) {
    const msg = `xquik: HTTP ${res.status}: ${body.slice(0, 200)}`
    throw res.status >= 500 ? new XquikDown(msg) : new Error(msg)
  }
  let page: SearchPage | null
  try {
    page = JSON.parse(body)
  } catch {
    throw new Error(`xquik: unexpected answer (not JSON): ${body.slice(0, 100)}`)
  }
  if (!Array.isArray(page?.tweets)) throw new Error('xquik: unexpected answer (no list of posts)')
  return page
}

async function savePosts(supabase: SupabaseClient, all: XPostRow[]) {
  const rows = [...new Map(all.map((r) => [r.id, r])).values()] // one row per id (an upsert can't take one twice)
  if (!rows.length) return
  // A post fetched again (an account turned back on) refreshes its text, which can change (an edit). Engagement counts (views,
  // likes, reposts, replies) aren't kept (log 2026-12-15)
  const { error } = await supabase.from('x_posts').upsert(rows.map((r) => ({ ...r, fetched_at: new Date().toISOString() })), { onConflict: 'id' })
  if (error) throw new Error(`save posts: ${error.message}`)
}

export type BackfillResult = { account: string; ok: boolean; posts: number; error?: string }

/**
 * An account's latest posts, once, when it's added. An account with none (missing, protected, or reposts only)
 * comes back with posts: 0; whether that's an error is the caller's call (add_x_account refuses it).
 */
export async function backfillAccount(supabase: SupabaseClient, source: PostSource, username: string): Promise<BackfillResult> {
  const startedAt = new Date().toISOString()
  try {
    const items = await source({ handles: [username], limit: BACKFILL_POSTS })
    const rows = items.map(toRow).filter((r): r is XPostRow => !!r && r.username === username)
    await savePosts(supabase, rows)
    await saveAuthors(supabase, items)
    await supabase.from('x_accounts').update({
      last_polled_at: startedAt,
      last_error: rows.length ? null : 'no posts found (the account may not exist, be protected, or only repost)',
      poll_errors: 0,
    }).eq('username', username)
    return { account: username, ok: true, posts: rows.length }
  } catch (e) {
    const msg = readableError((e as Error).message)
    await markFailed(supabase, [username], msg)
    return { account: username, ok: false, posts: 0, error: msg }
  }
}

// last_polled_at is the point the next poll asks from, so a failure leaves it alone (moving it would skip the posts
// in between); only the error is recorded. Returns how many times in a row they have failed now (the most of any of
// them), or null when that couldn't be read.
async function markFailed(supabase: SupabaseClient, usernames: string[], msg: string): Promise<number | null> {
  const { data } = await supabase.from('x_accounts').select('username, poll_errors').in('username', usernames)
  for (const a of data ?? []) {
    await supabase.from('x_accounts').update({ last_error: msg.slice(0, 500), poll_errors: a.poll_errors + 1 }).eq('username', a.username)
  }
  return data?.length ? Math.max(...data.map((a) => a.poll_errors + 1)) : null
}

/** The account fields a post's author carries; only those present, so a record without a bio doesn't erase it. */
export function authorProfile(a: NonNullable<XItem['author']>) {
  const desc = a.description?.trim()
  return {
    ...(a.id ? { x_user_id: a.id } : {}),
    ...(a.name ? { name: a.name } : {}),
    ...(desc !== undefined ? { description: desc || null } : {}),
    ...(typeof a.followers === 'number' ? { followers: a.followers } : {}),
    ...(a.verified !== undefined || a.isVerified !== undefined || a.isBlueVerified !== undefined
      ? { verified: !!(a.verified || a.isVerified || a.isBlueVerified) }
      : {}),
  }
}

/** Saves each account's id, name, bio, followers and verified flag from its newest post in the answer. */
async function saveAuthors(supabase: SupabaseClient, items: XItem[]) {
  const seen = new Map<string, ReturnType<typeof authorProfile>>()
  for (const it of items) {
    const u = it.author?.username?.toLowerCase()
    if (u && !seen.has(u)) seen.set(u, authorProfile(it.author!))
  }
  for (const [username, a] of seen) {
    if (Object.keys(a).length) await supabase.from('x_accounts').update(a).eq('username', username)
  }
}

export type PollSummary = {
  accounts: number
  new_posts: number
  items?: number // posts the poll's search returned (all accounts)
  capped?: true // the answer reached POLL_LIMIT: the oldest posts in the gap may be missing
  kept_since?: string // the answer had no posts, so the next poll asks from this point again
  backfilled: BackfillResult[]
  down_polls?: number // the poll failed because Xquik is down or busy: how many in a row have failed now
  deferred?: string // work left for the next run (no time left in this one)
  error?: string
}

// A search can take SEARCH_TIMEOUT_MS (100 s), and a run is stopped at 150 s: one backfill per run, and the
// poll only when it can still finish (log 2026-11-30)
export const BACKFILLS_PER_RUN = 1
export const POLL_START_BY_MS = 30_000

/**
 * One poll: accounts never polled get their backfill (one per run); the rest share one search asking for posts since the
 * oldest of their poll points. A failed one leaves their poll times as they were (the next run
 * asks from the same point) and is reported as `error`.
 */
export async function pollAccounts(supabase: SupabaseClient, source: PostSource, runStart = Date.now()): Promise<PollSummary> {
  const { data, error } = await supabase.from('x_accounts').select('username, last_polled_at').eq('active', true)
  if (error) throw new Error(`accounts: ${error.message}`)
  const fresh = (data ?? []).filter((a) => !a.last_polled_at).map((a) => a.username)
  const polled = (data ?? []).filter((a) => a.last_polled_at)
  const sum: PollSummary = { accounts: data?.length ?? 0, new_posts: 0, backfilled: [] }

  for (const u of fresh.slice(0, BACKFILLS_PER_RUN)) {
    const r = await backfillAccount(supabase, source, u)
    sum.backfilled.push(r)
    sum.new_posts += r.posts
  }
  const left = fresh.length - sum.backfilled.length
  if (left) sum.deferred = `${left} backfill${left > 1 ? 's' : ''}`
  if (!polled.length) return sum
  // Skipped, last_polled_at stays: the next run asks from the same point, so nothing is missed
  if (deadline(POLL_START_BY_MS, runStart).passed()) {
    sum.deferred = [sum.deferred, 'poll'].filter(Boolean).join(', ')
    return sum
  }

  const oldest = Math.min(...polled.map((a) => Date.parse(a.last_polled_at!)))
  const handles = polled.map((a) => a.username)
  let items: XItem[]
  try {
    items = await source({ handles, limit: POLL_LIMIT, sinceTime: new Date(oldest) })
  } catch (e) {
    const msg = readableError((e as Error).message)
    const inARow = await markFailed(supabase, handles, msg)
    if (e instanceof XquikDown && inARow) sum.down_polls = inARow
    sum.error = `x: ${msg}`
    return sum
  }
  const rows = items.map(toRow).filter((r): r is XPostRow => !!r && handles.includes(r.username))
  const { data: known } = await supabase.from('x_posts').select('id').in('id', rows.length ? rows.map((r) => r.id) : ['0'])
  const knownIds = new Set((known ?? []).map((r) => r.id))
  await savePosts(supabase, rows)
  await saveAuthors(supabase, items)
  sum.new_posts += rows.filter((r) => !knownIds.has(r.id)).length
  sum.items = items.length
  if (items.length >= POLL_LIMIT) sum.capped = true
  // The next poll asks from the second after the newest post here, not from this poll's time: a post the search didn't
  // show yet is still found, and none is paid for twice. An answer without posts leaves the point where it was, so if
  // the source broke quietly, the posts it missed are asked for again once it works.
  const next = rows.length ? new Date(Math.max(...rows.map((r) => Date.parse(r.ts))) + 1000).toISOString() : null
  const { error: uErr } = await supabase.from('x_accounts')
    .update({ ...(next ? { last_polled_at: next } : {}), last_error: null, poll_errors: 0 })
    .in('username', handles)
  if (uErr) throw new Error(`save poll state: ${uErr.message}`)
  if (!next) sum.kept_since = new Date(oldest).toISOString()
  return sum
}

/**
 * Whether a failed run is worth an alert (monitored's alertOn). A poll that failed because Xquik is down or busy isn't
 * until DOWN_ALERT_AFTER in a row: the next one asks from the same point, so nothing is lost (12-29: 90 failed runs in
 * a night, 12 alerts, nothing to do). Anything else is at once: no credits, a bad key, a failed backfill or gate.
 */
export function alertWorthy(body: unknown): boolean {
  const b = body as { down_polls?: number; backfilled?: { ok: boolean }[]; gate?: { error?: string } | null } | null
  if (!b?.down_polls || b.down_polls >= DOWN_ALERT_AFTER) return true
  return !!b.backfilled?.some((r) => !r.ok) || typeof b.gate?.error === 'string'
}

/**
 * Alerts when no account has had a post for QUIET_ALERT_MS (`keptSince`: the summary's kept_since): a source that
 * broke quietly answers like quiet accounts do (12-24: four days without posts, every run ok). Once per
 * QUIET_ALERT_MS: a run that alerted has quiet_alert in its summary. Returns whether it sent one.
 */
export async function alertQuiet(supabase: SupabaseClient, keptSince: string | undefined, send = sendTelegram): Promise<boolean> {
  if (!keptSince || Date.now() - Date.parse(keptSince) < QUIET_ALERT_MS) return false
  const { data, error } = await supabase.from('ingest_runs').select('id').eq('job', 'x-ingest').eq('summary->>quiet_alert', 'true')
    .gte('started_at', new Date(Date.now() - QUIET_ALERT_MS).toISOString()).limit(1)
  if (error) console.error('x: could not check for an earlier quiet alert:', error.message)
  if (error || data.length) return false
  return await send(`⚠️ X: no post from any account since ${kstTime(new Date(keptSince))} KST, though the searches succeed. Is Xquik still returning posts?`)
}
