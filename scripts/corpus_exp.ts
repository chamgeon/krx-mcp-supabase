// Corpus search experiments (docs/plan.md → Phase 4 → Experiments), run locally: nothing is written to production.
// Step 0 builds the test set for step 1 (chunk size): a frozen snapshot, documents cut into judging units, chunks at
// each size tested (unions of whole units, so a chunk's relevance follows from its units'), ~50 queries, a pool of
// units from several retrievers, and Sonnet's labels for the pool.
//
//   deno task corpus export          # snapshot of the corpus (read-only from production) → experiments/corpus/data/
//   deno task corpus build           # documents (Markdown), judging units, chunks at each size; no calls
//   deno task corpus queries         # logged queries + questions Sonnet writes from sampled long documents
//   deno task corpus embed           # voyage-4 embeddings of every chunk (each size) and every query
//   deno task corpus pool            # each retriever's top 30, mapped to units
//   deno task corpus judge           # Sonnet labels the pool's units (resumable: labels already given are kept)
//   deno task corpus step1           # step 1: recall at reading budgets per chunk size
//   deno task corpus review          # experiments/corpus/review.md: the labels per query, for checking by hand
//
// Data stays in experiments/ (gitignored: third-party posts, public repo). Keys: MONGODB_API_KEY (Voyage models
// through MongoDB Atlas) from the environment or supabase/.env; Anthropic from the environment or `ant auth login`.

import Anthropic from 'npm:@anthropic-ai/sdk@1.5.0'

const DIR = new URL('../experiments/corpus/', import.meta.url)
const DATA = new URL('data/', DIR)
const EMB = new URL('emb/', DIR)
const at = (name: string, dir = DIR) => new URL(name, dir)
const readJson = async <T>(name: string, dir = DIR): Promise<T> => JSON.parse(await Deno.readTextFile(at(name, dir)))
const writeJson = (name: string, data: unknown, dir = DIR) => Deno.writeTextFile(at(name, dir), JSON.stringify(data))

const JUDGE_MODEL = 'claude-sonnet-5-5'
const JUDGE_PRICE = { input: 2, output: 10 } // $ per million tokens
const EMBED_MODEL = 'voyage-4'
const EMBED_URL = 'https://ai.mongodb.com/v1/embeddings'

// Chunk sizes tested in step 1, the same for every source: transcripts are cut by characters too (their 30 s units
// merged up to the size), so every chunk costs a reader about the same
export const SIZES = [
  { id: 's300', chars: 300 },
  { id: 's600', chars: 600 },
  { id: 's1200', chars: 1200 },
] as const
const BUDGETS = [3000, 6000, 12000] // characters a caller reads from one search (today's search_telegram: ~4–7k)
const UNIT_MAX = 280 // judging units stay under the smallest chunk size, so every chunk is a union of whole units
const UNIT_SECONDS = 30 // a transcript's judging unit
const TOP = 30 // each retriever's depth in the pool

// ---- types ------------------------------------------------------------------------------------------

type Source = 'telegram' | 'x' | 'youtube'
type TgRow = { username: string; msg_id: number; ts: string; text: string; stock_codes: string[] | null; us_tickers: string[] | null; forwarded_from: string | null }
type XRow = { id: string; username: string; ts: string; text: string; quoted_text: string | null; url: string; stock_codes: string[] | null; us_tickers: string[] | null }
type YtRow = { video_id: string; channel: string; title: string; ts: string; segs: [number, string][] }
type StockRow = { isu_cd: string; isu_nm: string }

export type Doc = {
  id: string // tg:<channel>/<msg_id>, x:<id>, yt:<video_id>
  source: Source
  channel: string
  ts: string
  title: string | null
  link: string
  codes: string[]
  tickers: string[]
  md: string // the document as it would be stored: YAML frontmatter + body
  chars: number // body length
}
export type Unit = { id: string; doc: string; i: number; text: string; start?: number } // id: <doc>#<i>
export type Chunk = { id: string; doc: string; units: number[]; text: string } // id: <doc>@<first unit>
export type Query = {
  id: string
  text: string
  intent?: string // what the asker wants, for the judge (written queries)
  origin: 'log' | 'written' | 'filtered'
  style?: string
  since?: string
  until?: string
  codes?: string[]
  tickers?: string[]
  from?: string // the unit range a written query was made from: <doc>#<i>-<j>
}
type Hit = { unit: string; by: string[] } // a pooled unit and the retrievers that brought it
type Grade = 0 | 1 | 2

// ---- small helpers ----------------------------------------------------------------------------------

async function sql<T>(text: string): Promise<T[]> {
  const out = await new Deno.Command('supabase', { args: ['db', 'query', '--remote', '--read-only', text], stderr: 'piped' }).output()
  const s = new TextDecoder().decode(out.stdout)
  if (!out.success) throw new Error(`supabase db query: ${new TextDecoder().decode(out.stderr).slice(0, 500)}`)
  return JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)).rows as T[]
}

function rng(seed: number) { // mulberry32: the same sample every run
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffle<T>(xs: T[], rand: () => number): T[] {
  const a = [...xs]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

async function pool<T, R>(items: T[], n: number, f: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await f(items[i], i)
    }
  }))
  return out
}

async function envKey(name: string): Promise<string> {
  const v = Deno.env.get(name)
  if (v) return v
  const env = await Deno.readTextFile(new URL('../supabase/.env', import.meta.url)).catch(() => '')
  const m = env.match(new RegExp(`^${name}=(.*)$`, 'm'))
  if (!m) throw new Error(`${name} is not set (environment or supabase/.env)`)
  return m[1].trim().replace(/^["']|["']$/g, '')
}

// ---- export -----------------------------------------------------------------------------------------

async function exportData() {
  await Deno.mkdir(DATA, { recursive: true })
  const [{ cutoff }] = await sql<{ cutoff: string }>(`select now()::text as cutoff`)
  const notNoise = `coalesce(label, '') <> 'noise' and length(coalesce(text, '')) > 0 and ts <= '${cutoff}'`
  const tg = await sql<TgRow>(
    `select username, msg_id, ts, text, stock_codes, us_tickers, forwarded_from from telegram_messages where ${notNoise} order by ts`,
  )
  const x = await sql<XRow>(
    `select id, username, ts, text, quoted_text, url, stock_codes, us_tickers from x_posts where ${notNoise} order by ts`,
  )
  const yt = await sql<YtRow>(
    `select v.video_id, coalesce(c.title, v.channel_id) as channel, v.title, v.published_at as ts, ` +
      `(select jsonb_agg(jsonb_build_array(round((s->>'start')::numeric, 1), s->>'text')) from jsonb_array_elements(v.segments) s) as segs ` +
      `from youtube_videos v left join youtube_channels c using (channel_id) ` +
      `where v.transcript_status = 'ok' and v.segments is not null and v.published_at <= '${cutoff}' order by v.published_at`,
  )
  const stocks = await sql<StockRow>(
    `select isu_cd, isu_nm from prices where bas_dd = (select max(bas_dd) from daily_prices) order by isu_cd`,
  )
  await writeJson('telegram.json', tg, DATA)
  await writeJson('x.json', x, DATA)
  await writeJson('youtube.json', yt, DATA)
  await writeJson('stocks.json', stocks, DATA)
  await writeJson('snapshot.json', { cutoff, telegram: tg.length, x: x.length, youtube: yt.length }, DATA)
  console.log(`snapshot at ${cutoff}: ${tg.length} Telegram posts, ${x.length} X posts, ${yt.length} transcripts, ${stocks.length} stocks`)
}

// ---- documents, units, chunks -----------------------------------------------------------------------

const BULLET = /^(?:[•·▪◦‣\-–*]|💬|\d{1,2}[.)]\s|[a-z][.)]\s)/u
const HEADER = /^(?:(?:\p{Extended_Pictographic}|\p{Regional_Indicator})|【|\[[^\]]{2,40}\])/u

/** Text cut at sentence ends (else spaces) into pieces of at most `max` characters. */
function sentences(text: string, max: number): string[] {
  const parts = text.split(/(?<=[.!?。]|다\.|요\.)\s+|\n/u).map((s) => s.trim()).filter(Boolean)
  const out: string[] = []
  let cur = ''
  for (let p of parts) {
    while (p.length > max) { // a run-on sentence: cut at a space
      const cut = p.lastIndexOf(' ', max) > max / 2 ? p.lastIndexOf(' ', max) : max
      if (cur) out.push(cur), cur = ''
      out.push(p.slice(0, cut).trim())
      p = p.slice(cut).trim()
    }
    if (cur && cur.length + 1 + p.length > max) out.push(cur), cur = p
    else cur = cur ? `${cur} ${p}` : p
  }
  if (cur) out.push(cur)
  return out
}

/** A post's judging units: the whole post when short; else its paragraphs and bullets, each under UNIT_MAX. */
export function postUnits(text: string): string[] {
  const t = text.trim()
  if (t.length <= UNIT_MAX) return [t]
  const blocks: string[] = []
  let cur: string[] = []
  const end = () => {
    if (cur.length) blocks.push(cur.join('\n'))
    cur = []
  }
  for (const raw of t.split('\n')) {
    const s = raw.trim()
    if (!s || /^[━─=_~\-]{5,}$/u.test(s)) {
      end()
      continue
    }
    if (BULLET.test(s) || HEADER.test(s)) end()
    cur.push(s)
  }
  end()
  const pieces = blocks.flatMap((b) => (b.length <= UNIT_MAX ? [b] : sentences(b, UNIT_MAX)))
  const out: string[] = [] // a short piece (a header, a one-line lead) joins the next one
  let carry = ''
  for (const p of pieces) {
    const joined = carry ? `${carry}\n${p}` : p
    if (joined.length < 80) carry = joined
    else if (carry && joined.length > UNIT_MAX) out.push(carry), carry = p.length < 80 ? p : (out.push(p), '')
    else out.push(joined), carry = ''
  }
  if (carry) {
    if (out.length && out[out.length - 1].length + 1 + carry.length <= UNIT_MAX) out[out.length - 1] += `\n${carry}`
    else out.push(carry)
  }
  return out
}

/** A transcript's judging units: UNIT_SECONDS windows of its segments. */
function transcriptUnits(segs: [number, string][]): { text: string; start: number }[] {
  const by = new Map<number, string[]>()
  for (const [start, text] of segs) {
    const w = Math.floor(start / UNIT_SECONDS)
    const s = text.replace(/\s+/g, ' ').trim()
    if (s && s !== '[음악]' && s !== '[Music]') (by.get(w) ?? by.set(w, []).get(w)!).push(s)
  }
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([w, t]) => ({ text: t.join(' '), start: w * UNIT_SECONDS }))
}

const yaml = (o: Record<string, unknown>) =>
  '---\n' + Object.entries(o).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? `[${v.join(', ')}]` : JSON.stringify(v)}`).join('\n') + '\n---\n'

const SEP_LEN = 2
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`

/** Chunks at one size: consecutive units merged up to the target (a unit over it is a chunk of its own). */
export function chunkDoc(doc: Doc, units: Unit[], size: typeof SIZES[number]): Chunk[] {
  const out: Chunk[] = []
  const push = (us: Unit[]) =>
    out.push({ id: `${doc.id}@${us[0].i}`, doc: doc.id, units: us.map((u) => u.i), text: us.map((u) => u.text).join(doc.source === 'youtube' ? ' ' : '\n\n') })
  let cur: Unit[] = []
  let len = 0
  for (const u of units) {
    if (cur.length && len + SEP_LEN + u.text.length > size.chars) push(cur), cur = [], len = 0
    cur.push(u)
    len += (len ? SEP_LEN : 0) + u.text.length
  }
  if (cur.length) push(cur)
  return out
}

async function build() {
  const tg = await readJson<TgRow[]>('telegram.json', DATA)
  const x = await readJson<XRow[]>('x.json', DATA)
  const yt = await readJson<YtRow[]>('youtube.json', DATA)
  const docs: Doc[] = []
  const units: Unit[] = []
  const add = (doc: Omit<Doc, 'md' | 'chars'>, body: string, us: { text: string; start?: number }[]) => {
    const front = yaml({ source: doc.source, channel: doc.channel, time: doc.ts, link: doc.link, title: doc.title, kr_codes: doc.codes, us_tickers: doc.tickers })
    docs.push({ ...doc, md: front + body, chars: body.length })
    us.forEach((u, i) => units.push({ id: `${doc.id}#${i}`, doc: doc.id, i, text: u.text, ...(u.start != null ? { start: u.start } : {}) }))
  }
  for (const p of tg) {
    const body = p.text.trim()
    add({ id: `tg:${p.username}/${p.msg_id}`, source: 'telegram', channel: p.username, ts: p.ts, title: null, link: `https://t.me/${p.username}/${p.msg_id}`, codes: p.stock_codes ?? [], tickers: p.us_tickers ?? [] }, body, postUnits(body).map((text) => ({ text })))
  }
  for (const p of x) {
    const body = p.quoted_text ? `${p.text.trim()}\n\n> ${p.quoted_text.trim().replace(/\n/g, '\n> ')}` : p.text.trim()
    add({ id: `x:${p.id}`, source: 'x', channel: p.username, ts: p.ts, title: null, link: p.url, codes: p.stock_codes ?? [], tickers: p.us_tickers ?? [] }, body, postUnits(body).map((text) => ({ text })))
  }
  for (const v of yt) {
    const us = transcriptUnits(v.segs ?? [])
    if (!us.length) continue
    const body = us.map((u) => `[${mmss(u.start)}] ${u.text}`).join('\n\n')
    add({ id: `yt:${v.video_id}`, source: 'youtube', channel: v.channel, ts: v.ts, title: v.title, link: `https://www.youtube.com/watch?v=${v.video_id}`, codes: [], tickers: [] }, body, us)
  }
  await writeJson('docs.json', docs)
  await writeJson('units.json', units)
  const unitsOf = Map.groupBy(units, (u) => u.doc)
  console.log(`${docs.length} documents, ${units.length} units (median ${median(units.map((u) => u.text.length))} chars, max ${Math.max(...units.map((u) => u.text.length))})`)
  for (const size of SIZES) {
    const chunks = docs.flatMap((d) => chunkDoc(d, unitsOf.get(d.id)!, size))
    await writeJson(`chunks_${size.id}.json`, chunks)
    const lens = chunks.map((c) => c.text.length)
    console.log(`${size.id}: ${chunks.length} chunks, median ${median(lens)} chars, p90 ${pct(lens, 0.9)}, max ${Math.max(...lens)}, total ${(lens.reduce((a, b) => a + b, 0) / 1e6).toFixed(2)}M`)
  }
}

const median = (xs: number[]) => pct(xs, 0.5)
function pct(xs: number[], p: number) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]
}

// ---- queries ----------------------------------------------------------------------------------------

// From the logged search calls (tool_calls): the retry pairs (a caller searching again in the other language or with
// related words) and the concept searches substring search handles worst. Their `since` is kept as a filter.
const LOGGED: { text: string; since?: string }[] = [
  { text: '한한령', since: '2026-11-17' },
  { text: '한중', since: '2026-11-17' },
  { text: 'China chips', since: '2026-11-18' },
  { text: '수출 승인', since: '2026-11-18' },
  { text: 'Hunterbrook', since: '2026-11-18' },
  { text: '헌터브룩', since: '2026-11-18' },
  { text: '엔비디아 악재', since: '2026-11-24' },
  { text: '스캔들', since: '2026-11-24' },
  { text: 'fund flows Korea', since: '2026-10-01' },
  { text: '순유출 한국', since: '2026-10-01' },
  { text: 'ETF 자금', since: '2026-11-01' },
  { text: 'EPFR', since: '2026-10-01' },
  { text: '스페이스X 합병', since: '2026-12-03' },
  { text: '초전도', since: '2026-12-02' },
  { text: 'VIX', since: '2026-11-25' },
]

const STYLES = {
  'ko-question': 'a question in Korean, as an investor would ask it, describing what they want in their own words: avoid the passage\'s distinctive words and phrases',
  'cross-lingual': 'a short search query in the language the passage is NOT in (English for a Korean passage, Korean for an English one), as someone reading the other language would type it',
  'ko-keywords': 'a short keyword search in Korean (2 to 4 words), the way people type into a search box; it may name the company or topic',
} as const

const QUERY_SCHEMA = {
  type: 'object',
  properties: {
    query: { type: 'string' },
    intent: { type: 'string', description: 'one sentence: what the asker wants to find, without the passage\'s specifics' },
  },
  required: ['query', 'intent'],
  additionalProperties: false,
}

async function ask<T>(client: Anthropic, system: string, user: string, schema: object, maxTokens = 2000): Promise<{ out: T; usage: { input: number; output: number } }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await client.messages.create({
        model: JUDGE_MODEL,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: user }],
        output_config: { effort: 'low', format: { type: 'json_schema', schema } },
      } as Anthropic.MessageCreateParamsNonStreaming)
      if (res.stop_reason !== 'end_turn') throw new Error(`stop_reason ${res.stop_reason}`)
      const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
      return { out: JSON.parse(text) as T, usage: { input: res.usage.input_tokens, output: res.usage.output_tokens } }
    } catch (e) {
      if (attempt >= 3) throw e
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt))
    }
  }
}

const cost = (u: { input: number; output: number }) => (u.input * JUDGE_PRICE.input + u.output * JUDGE_PRICE.output) / 1e6

async function makeQueries() {
  const docs = await readJson<Doc[]>('docs.json')
  const units = await readJson<Unit[]>('units.json')
  const stocks = new Map((await readJson<StockRow[]>('stocks.json', DATA)).map((s) => [s.isu_cd, s.isu_nm]))
  const unitsOf = Map.groupBy(units, (u) => u.doc)
  const rand = rng(20261204)
  const client = new Anthropic()
  const total = { input: 0, output: 0 }
  const queries: Query[] = LOGGED.map((q, i) => ({ id: `log${i + 1}`, text: q.text, origin: 'log', since: q.since }))

  // Written: 25 long documents (13 transcripts, 12 Telegram posts over 1,500 characters), one passage of ~1,200
  // characters each, so the queries ask about one part of a long document (where chunk size matters).
  const long = [
    ...shuffle(docs.filter((d) => d.source === 'youtube' && unitsOf.get(d.id)!.length >= 8), rand).slice(0, 13),
    ...shuffle(docs.filter((d) => d.source === 'telegram' && d.chars > 1500 && unitsOf.get(d.id)!.length >= 4), rand).slice(0, 12),
  ]
  const styles = Object.keys(STYLES) as (keyof typeof STYLES)[]
  const passage = (d: Doc, rand: () => number) => {
    const us = unitsOf.get(d.id)!
    let i = Math.floor(rand() * Math.max(1, us.length - 3))
    const out: Unit[] = []
    let len = 0
    for (; i < us.length && len < 1200; i++) out.push(us[i]), len += us[i].text.length
    return out
  }
  const SYSTEM = 'You write test queries for a search tool over Korean and US stock market posts (Telegram channels, X ' +
    'accounts) and YouTube transcripts, used by investors through an AI assistant. Given a passage from one document, ' +
    'write one query whose answer is in this passage: about a specific claim, figure, view or event in it, not the ' +
    'document as a whole. It must make sense to someone who has not seen the passage (no "this video", no "the author"). ' +
    'Prefer what an investor would actually look for: a company\'s news or outlook, a sector call, a macro view, flows, a ' +
    'policy and its market impact. Also give the intent.'
  const written = await pool(long, 6, async (d, n) => {
    const us = passage(d, rand)
    const style = styles[n % styles.length]
    const head = `${d.source} · ${d.channel} · ${d.ts.slice(0, 10)}${d.title ? ` · ${d.title}` : ''}`
    const { out, usage } = await ask<{ query: string; intent: string }>(client, SYSTEM,
      `Style: ${STYLES[style]}\n\nDocument: ${head}\n\nPassage:\n${us.map((u) => u.text).join('\n\n')}`, QUERY_SCHEMA)
    total.input += usage.input
    total.output += usage.output
    return { id: `w${n + 1}`, text: out.query, intent: out.intent, origin: 'written' as const, style, from: `${d.id}#${us[0].i}-${us.at(-1)!.i}` }
  })
  queries.push(...written)

  // Filtered: 10 posts over 600 characters tagged with one KR stock (different stocks), a question about that stock
  // limited to the post's week (filters: the stock code and the period).
  const seen = new Set<string>()
  const tagged = shuffle(docs.filter((d) => d.chars > 600 && d.codes.length === 1 && stocks.has(d.codes[0])), rand)
    .filter((d) => !seen.has(d.codes[0]) && seen.add(d.codes[0])).slice(0, 10)
  const FSYSTEM = SYSTEM + ' The query is about the named company and is run with filters (the company\'s stock code ' +
    'and a one-week period), so it should ask about what was said about the company, in Korean, as an investor would.'
  const filtered = await pool(tagged, 6, async (d, n) => {
    const name = stocks.get(d.codes[0])!
    const us = unitsOf.get(d.id)!
    const { out, usage } = await ask<{ query: string; intent: string }>(client, FSYSTEM,
      `Company: ${name} (${d.codes[0]})\n\nDocument: ${d.source} · ${d.channel} · ${d.ts.slice(0, 10)}\n\nPassage:\n${us.map((u) => u.text).join('\n\n').slice(0, 2500)}`,
      QUERY_SCHEMA)
    total.input += usage.input
    total.output += usage.output
    const day = Date.parse(d.ts)
    return {
      id: `f${n + 1}`, text: out.query, intent: out.intent, origin: 'filtered' as const, codes: d.codes,
      since: new Date(day - 3 * 86400e3).toISOString().slice(0, 10), until: new Date(day + 4 * 86400e3).toISOString().slice(0, 10), from: d.id,
    }
  })
  queries.push(...filtered)
  await writeJson('queries.json', queries)
  for (const q of queries) console.log(`${q.id.padEnd(5)} ${q.origin.padEnd(8)} ${q.text}${q.since ? `  [${q.since}${q.until ? ` → ${q.until}` : ''}${q.codes ? ` ${q.codes}` : ''}]` : ''}`)
  console.log(`${queries.length} queries; Sonnet $${cost(total).toFixed(3)}`)
}

// ---- embeddings -------------------------------------------------------------------------------------

async function voyage(key: string, texts: string[], inputType: 'document' | 'query'): Promise<{ vecs: number[][]; tokens: number }> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(EMBED_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: texts, model: EMBED_MODEL, input_type: inputType }),
    })
    if (res.ok) {
      const j = await res.json() as { data: { index: number; embedding: number[] }[]; usage: { total_tokens: number } }
      return { vecs: j.data.sort((a, b) => a.index - b.index).map((d) => d.embedding), tokens: j.usage.total_tokens }
    }
    const body = await res.text()
    if (attempt >= 5 || (res.status !== 429 && res.status < 500)) throw new Error(`voyage HTTP ${res.status}: ${body.slice(0, 300)}`)
    await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt))
  }
}

/** Embeds texts in batches (≤ 64 texts, ≤ ~60k characters each) and writes them as one Float32 file. */
async function embedAll(key: string, name: string, texts: string[], inputType: 'document' | 'query') {
  const file = at(`${name}.f32`, EMB)
  if (await Deno.stat(file).then((s) => s.size === texts.length * 1024 * 4, () => false)) {
    console.log(`${name}: already embedded (${texts.length})`)
    return
  }
  const batches: number[][] = []
  let cur: number[] = []
  let len = 0
  texts.forEach((t, i) => {
    if (cur.length && (cur.length >= 64 || len + t.length > 60_000)) batches.push(cur), cur = [], len = 0
    cur.push(i)
    len += t.length
  })
  if (cur.length) batches.push(cur)
  const out = new Float32Array(texts.length * 1024)
  let tokens = 0
  let done = 0
  await pool(batches, 6, async (b) => {
    const { vecs, tokens: t } = await voyage(key, b.map((i) => texts[i]), inputType)
    vecs.forEach((v, k) => out.set(v, b[k] * 1024))
    tokens += t
    if (++done % 20 === 0) console.log(`  ${name}: ${done}/${batches.length} batches`)
  })
  await Deno.writeFile(file, new Uint8Array(out.buffer))
  console.log(`${name}: ${texts.length} texts, ${tokens.toLocaleString()} tokens`)
}

async function embed() {
  await Deno.mkdir(EMB, { recursive: true })
  const key = await envKey('MONGODB_API_KEY')
  for (const size of SIZES) {
    const chunks = await readJson<Chunk[]>(`chunks_${size.id}.json`)
    await embedAll(key, `${EMBED_MODEL}_${size.id}`, chunks.map((c) => c.text), 'document')
  }
  const queries = await readJson<Query[]>('queries.json')
  await Deno.remove(at(`${EMBED_MODEL}_queries.f32`, EMB)).catch(() => {}) // queries change between runs: always redone
  await embedAll(key, `${EMBED_MODEL}_queries`, queries.map((q) => q.text), 'query')
}

async function loadVecs(name: string): Promise<Float32Array> {
  const b = await Deno.readFile(at(`${name}.f32`, EMB))
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4)
}

// ---- retrievers and the pool ------------------------------------------------------------------------

type Ctx = { docs: Map<string, Doc>; units: Unit[]; stocks: Map<string, string> }

/** The query's filters: period, and stock tags when it has them. */
function inScope(q: Query, d: Doc): boolean {
  if (q.since && d.ts < q.since) return false
  if (q.until && d.ts >= q.until) return false
  if (q.codes?.length && !q.codes.some((c) => d.codes.includes(c))) return false
  if (q.tickers?.length && !q.tickers.some((t) => d.tickers.includes(t))) return false
  return true
}

const newest = (ctx: Ctx) => (a: Unit, b: Unit) => ctx.docs.get(b.doc)!.ts.localeCompare(ctx.docs.get(a.doc)!.ts) || a.i - b.i

/** Today's search_telegram, per unit: every word as a case-insensitive substring, newest first. */
function substring(q: Query, ctx: Ctx): string[] {
  const terms = q.text.toLowerCase().split(/\s+/).filter(Boolean)
  return ctx.units.filter((u) => inScope(q, ctx.docs.get(u.doc)!) && terms.every((t) => u.text.toLowerCase().includes(t)))
    .sort(newest(ctx)).slice(0, TOP).map((u) => u.id)
}

function trigrams(s: string): Set<string> {
  const out = new Set<string>()
  for (const w of s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    const p = `  ${w} `
    for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3))
  }
  return out
}

/** pg_trgm's word_similarity, roughly: the share of the query's trigrams found in the unit. */
function trigram(q: Query, ctx: Ctx, cache: Map<string, Set<string>>): string[] {
  const qt = trigrams(q.text)
  if (!qt.size) return []
  const scored: [string, number][] = []
  for (const u of ctx.units) {
    if (!inScope(q, ctx.docs.get(u.doc)!)) continue
    let ut = cache.get(u.id)
    if (!ut) cache.set(u.id, ut = trigrams(u.text))
    let n = 0
    for (const t of qt) if (ut.has(t)) n++
    if (n / qt.size >= 0.3) scored.push([u.id, n / qt.size])
  }
  return scored.sort((a, b) => b[1] - a[1]).slice(0, TOP).map(([id]) => id)
}

/** The stock filter alone (filtered queries): the newest tagged documents, their units that name the stock. */
function ticker(q: Query, ctx: Ctx): string[] {
  if (!q.codes?.length && !q.tickers?.length) return []
  const names = [...(q.codes ?? []).map((c) => ctx.stocks.get(c)).filter((n): n is string => !!n), ...(q.tickers ?? [])]
  const docs = [...ctx.docs.values()].filter((d) => inScope(q, d)).sort((a, b) => b.ts.localeCompare(a.ts))
  const out: string[] = []
  for (const d of docs) {
    const us = ctx.units.filter((u) => u.doc === d.id) // small corpus: fine
    const named = us.filter((u) => names.some((n) => u.text.includes(n)))
    out.push(...(named.length ? named : us.slice(0, 1)).map((u) => u.id))
    if (out.length >= TOP) break
  }
  return out.slice(0, TOP)
}

/** Dense: the query's top chunks by cosine (voyage vectors are unit length), within its filters. */
function dense(qv: Float32Array, q: Query, chunks: Chunk[], vecs: Float32Array, ctx: Ctx, k = TOP): Chunk[] {
  const scored: [number, number][] = []
  for (let c = 0; c < chunks.length; c++) {
    if (!inScope(q, ctx.docs.get(chunks[c].doc)!)) continue
    let s = 0
    const o = c * 1024
    for (let i = 0; i < 1024; i++) s += qv[i] * vecs[o + i]
    scored.push([c, s])
  }
  return scored.sort((a, b) => b[1] - a[1]).slice(0, k).map(([c]) => chunks[c])
}

/** The top of a ranking a reader gets through: chunks until `budget` characters, and at least `min` chunks. */
function readable(ranked: Chunk[], budget: number, min = 0): Chunk[] {
  const out: Chunk[] = []
  let len = 0
  for (const c of ranked) {
    if (out.length >= min && len >= budget) break
    out.push(c)
    len += c.text.length
  }
  return out
}

async function loadCtx(): Promise<Ctx> {
  return {
    docs: new Map((await readJson<Doc[]>('docs.json')).map((d) => [d.id, d])),
    units: await readJson<Unit[]>('units.json'),
    stocks: new Map((await readJson<StockRow[]>('stocks.json', DATA)).map((s) => [s.isu_cd, s.isu_nm])),
  }
}

async function makePool() {
  const ctx = await loadCtx()
  const queries = await readJson<Query[]>('queries.json')
  const qvecs = await loadVecs(`${EMBED_MODEL}_queries`)
  const sized = await Promise.all(SIZES.map(async (s) => ({ id: s.id, chunks: await readJson<Chunk[]>(`chunks_${s.id}.json`), vecs: await loadVecs(`${EMBED_MODEL}_${s.id}`) })))
  const cache = new Map<string, Set<string>>()
  const out: Record<string, Hit[]> = {}
  for (const [n, q] of queries.entries()) {
    const hits = new Map<string, Set<string>>()
    const add = (by: string, ids: string[]) => ids.forEach((id) => (hits.get(id) ?? hits.set(id, new Set()).get(id)!).add(by))
    add('substring', substring(q, ctx))
    add('trigram', trigram(q, ctx, cache))
    add('ticker', ticker(q, ctx))
    const qv = qvecs.subarray(n * 1024, (n + 1) * 1024)
    for (const s of sized) add(`dense_${s.id}`, readable(dense(qv, q, s.chunks, s.vecs, ctx, 400), Math.max(...BUDGETS), TOP).flatMap((c) => c.units.map((i) => `${c.doc}#${i}`)))
    out[q.id] = [...hits.entries()].map(([unit, by]) => ({ unit, by: [...by] }))
  }
  await writeJson('pool.json', out)
  const sizes = Object.values(out).map((h) => h.length)
  const units = new Map(ctx.units.map((u) => [u.id, u]))
  const chars = Object.values(out).flat().reduce((a, h) => a + units.get(h.unit)!.text.length, 0)
  console.log(`pool: ${sizes.reduce((a, b) => a + b, 0)} units over ${queries.length} queries (median ${median(sizes)}, max ${Math.max(...sizes)}), ${(chars / 1e6).toFixed(2)}M chars to judge`)
}

// ---- judging ----------------------------------------------------------------------------------------

const JUDGE_SYSTEM = 'You judge search results for a research tool over Korean and US stock market posts (Telegram ' +
  'channels, X accounts) and YouTube transcripts; investors use it through an AI assistant. For the query, grade each ' +
  'passage on its own text (the document line only says where it is from):\n' +
  '2 = relevant: it contains information the asker is looking for (it answers the query, or reports, explains or ' +
  'comments on exactly what is asked).\n' +
  '1 = partly relevant: it is on the query\'s topic and the asker would want to see it, but it adds little (a passing ' +
  'mention, a headline with no substance, a closely related point).\n' +
  '0 = not relevant: another topic, or only a shared word.\n' +
  'Keyword-style queries mean the topic they name: a company name asks for news and views on that company. Languages ' +
  'don\'t matter: a Korean passage can answer an English query. Grade every passage id you are given.'

const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    grades: {
      type: 'array',
      items: { type: 'object', properties: { id: { type: 'integer' }, grade: { type: 'integer', enum: [0, 1, 2] } }, required: ['id', 'grade'], additionalProperties: false },
    },
  },
  required: ['grades'],
  additionalProperties: false,
}

function queryLine(q: Query, stocks: Map<string, string>): string {
  const filters = [
    q.since || q.until ? `period ${q.since ?? '…'} to ${q.until ?? 'now'}` : '',
    q.codes?.length ? `stock ${q.codes.map((c) => `${stocks.get(c) ?? ''} (${c})`).join(', ')}` : '',
  ].filter(Boolean)
  return `Query: ${q.text}${q.intent ? `\nThe asker wants: ${q.intent}` : ''}${filters.length ? `\nFilters: ${filters.join('; ')}` : ''}`
}

function unitHead(d: Doc, u: Unit): string {
  const when = d.ts.slice(0, 10)
  if (d.source === 'youtube') return `YouTube · ${d.channel} · ${when} · "${d.title}" at ${mmss(u.start ?? 0)}`
  return `${d.source === 'x' ? 'X' : 'Telegram'} · ${d.channel} · ${when}`
}

async function judge() {
  const ctx = await loadCtx()
  const units = new Map(ctx.units.map((u) => [u.id, u]))
  const queries = await readJson<Query[]>('queries.json')
  const pooled = await readJson<Record<string, Hit[]>>('pool.json')
  const labels: Record<string, Record<string, Grade>> = await readJson<Record<string, Record<string, Grade>>>('labels.json').catch(() => ({}))
  const jobs: { q: Query; ids: string[] }[] = []
  for (const q of queries) {
    const have = labels[q.id] ?? {}
    const todo = (pooled[q.id] ?? []).map((h) => h.unit).filter((id) => !(id in have))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })) // a document's units side by side
    for (let i = 0; i < todo.length; i += 40) jobs.push({ q, ids: todo.slice(i, i + 40) })
  }
  console.log(`${jobs.length} judge calls for ${jobs.reduce((a, j) => a + j.ids.length, 0)} units`)
  if (!jobs.length) return
  const client = new Anthropic()
  const total = { input: 0, output: 0 }
  let done = 0
  let save = Promise.resolve()
  await pool(jobs, 8, async ({ q, ids }) => {
    const body = ids.map((id, k) => {
      const u = units.get(id)!
      return `[${k + 1}] ${unitHead(ctx.docs.get(u.doc)!, u)}\n${u.text}`
    }).join('\n\n')
    const { out, usage } = await ask<{ grades: { id: number; grade: Grade }[] }>(client, JUDGE_SYSTEM,
      `${queryLine(q, ctx.stocks)}\n\nPassages:\n\n${body}`, JUDGE_SCHEMA, 4000)
    total.input += usage.input
    total.output += usage.output
    const got = labels[q.id] ??= {}
    for (const g of out.grades) if (g.id >= 1 && g.id <= ids.length) got[ids[g.id - 1]] = g.grade
    const missing = ids.filter((id) => !(id in got))
    if (missing.length) console.warn(`  ${q.id}: ${missing.length} passages left ungraded (judged next run)`)
    if (++done % 10 === 0 || done === jobs.length) {
      console.log(`  ${done}/${jobs.length} calls, $${cost(total).toFixed(2)}`)
      save = save.then(() => writeJson('labels.json', labels)) // resumable
    }
  })
  await save
  await writeJson('labels.json', labels)
  console.log(`judged; Sonnet $${cost(total).toFixed(2)} (${total.input.toLocaleString()} in, ${total.output.toLocaleString()} out)`)
  summary(queries, pooled, labels)
}

function summary(queries: Query[], pooled: Record<string, Hit[]>, labels: Record<string, Record<string, Grade>>) {
  const by = new Map<string, { found: number; rel: number }>()
  for (const q of queries) {
    const rel = new Set(Object.entries(labels[q.id] ?? {}).filter(([, g]) => g >= 1).map(([id]) => id))
    for (const h of pooled[q.id] ?? []) {
      for (const r of h.by) {
        const s = by.get(r) ?? by.set(r, { found: 0, rel: 0 }).get(r)!
        s.found++
        if (rel.has(h.unit)) s.rel++
      }
    }
  }
  for (const q of queries) {
    const g = Object.values(labels[q.id] ?? {})
    console.log(`${q.id.padEnd(5)} ${String(g.filter((x) => x === 2).length).padStart(4)} relevant ${String(g.filter((x) => x === 1).length).padStart(4)} partly / ${g.length}  ${q.text}`)
  }
  console.log('retriever: units brought → judged relevant (grade ≥ 1)')
  for (const [r, s] of by) console.log(`  ${r.padEnd(12)} ${s.found} → ${s.rel} (${((100 * s.rel) / Math.max(1, s.found)).toFixed(0)}%)`)
}

async function review() {
  const ctx = await loadCtx()
  const units = new Map(ctx.units.map((u) => [u.id, u]))
  const queries = await readJson<Query[]>('queries.json')
  const pooled = await readJson<Record<string, Hit[]>>('pool.json')
  const labels = await readJson<Record<string, Record<string, Grade>>>('labels.json')
  const lines = ['# Step 0 labels, for checking by hand', '', 'Grades: 2 relevant, 1 partly, 0 not. Pooled by: the retrievers that brought the unit.', '']
  for (const q of queries) {
    lines.push(`## ${q.id}: ${q.text}`, '', queryLine(q, ctx.stocks).split('\n').slice(1).join('  \n'), '')
    const hits = (pooled[q.id] ?? []).map((h) => ({ ...h, g: labels[q.id]?.[h.unit] })).sort((a, b) => (b.g ?? -1) - (a.g ?? -1))
    for (const h of hits.filter((h) => (h.g ?? 0) >= 1)) {
      const u = units.get(h.unit)!
      lines.push(`- **${h.g}** ${unitHead(ctx.docs.get(u.doc)!, u)} · ${ctx.docs.get(u.doc)!.link} · _${h.by.join(', ')}_`, `  > ${u.text.replace(/\n/g, ' ').slice(0, 300)}`)
    }
    lines.push('', `${hits.filter((h) => h.g === 0).length} judged not relevant.`, '')
  }
  await Deno.writeTextFile(at('review.md'), lines.join('\n'))
  console.log(`wrote ${at('review.md').pathname}`)
}

// ---- step 1: chunk size ----------------------------------------------------------------------------

/**
 * What a result costs besides its text: its metadata as corpus_search would return it, pretty-printed JSON like the
 * other tools (channel, time, link; a video's title and timestamp; at most 5 stocks with names).
 */
function overheadOf(d: Doc, stocks: Map<string, string>): number {
  const m: Record<string, unknown> = { channel: d.channel, time: '2026-11-19 08:37 KST', text: '' }
  if (d.title) Object.assign(m, { title: d.title, at: '12:30' })
  if (d.codes.length) m.stocks = d.codes.slice(0, 5).map((c) => ({ code: c, name: stocks.get(c) ?? null }))
  if (d.tickers.length) m.us_stocks = d.tickers.slice(0, 5)
  m.link = d.link
  return JSON.stringify(m, null, 1).length
}

/** How many results a reader opens within the budget (the last one maybe partly). */
function countRead(ranked: Chunk[], budget: number, units: Map<string, Unit>, overhead: (c: Chunk) => number): number {
  let left = budget
  let k = 0
  for (const c of ranked) {
    left -= overhead(c)
    if (left <= 0) break
    k++
    for (const i of c.units) {
      const len = units.get(`${c.doc}#${i}`)!.text.length + SEP_LEN
      if (len > left) return k
      left -= len
    }
  }
  return k
}

/**
 * Recall at a reading budget: the reader goes down the ranking and reads results (metadata + chunk) until the budget is spent
 * (the chunk crossing it is read up to the budget: its units that fit are counted). Recall = relevant units read /
 * relevant units judged, per query, averaged over queries that have any. Also split by source, as a check.
 */
async function step1() {
  const ctx = await loadCtx()
  const units = new Map(ctx.units.map((u) => [u.id, u]))
  const queries = await readJson<Query[]>('queries.json')
  const labels = await readJson<Record<string, Record<string, Grade>>>('labels.json')
  const qvecs = await loadVecs(`${EMBED_MODEL}_queries`)
  const cost = new Map([...ctx.docs.values()].map((d) => [d.id, overheadOf(d, ctx.stocks)]))
  const overhead = (c: Chunk) => cost.get(c.doc)!
  const kinds = { all: () => true, posts: (id: string) => !id.startsWith('yt:'), transcripts: (id: string) => id.startsWith('yt:') }
  console.log(`recall (units graded ≥ 1; grade 2 only in brackets), mean over queries; ${EMBED_MODEL}, no summaries; each result's metadata counted`)
  const rows: string[][] = []
  const usage: string[] = []
  let unjudged = 0
  for (const size of SIZES) {
    const chunks = await readJson<Chunk[]>(`chunks_${size.id}.json`)
    const vecs = await loadVecs(`${EMBED_MODEL}_${size.id}`)
    const ranked = queries.map((q, n) => dense(qvecs.subarray(n * 1024, (n + 1) * 1024), q, chunks, vecs, ctx, 400))
    for (const budget of BUDGETS) {
      const row = [size.id, String(budget)]
      const use = { chars: 0, results: 0, exhausted: 0, n: 0 }
      for (const [kind, keep] of Object.entries(kinds)) {
        for (const minGrade of [1, 2]) {
          const rs: number[] = []
          for (const [n, q] of queries.entries()) {
            const rel = Object.entries(labels[q.id] ?? {}).filter(([id, g]) => g >= minGrade && keep(id)).map(([id]) => id)
            if (!rel.length) continue
            const read = new Set<string>()
            let left = budget
            for (const c of ranked[n]) {
              left -= overhead(c) // each result's metadata
              if (left <= 0) break
              for (const i of c.units) {
                const id = `${c.doc}#${i}`
                const len = units.get(id)!.text.length + SEP_LEN
                if (len > left) {
                  left = 0
                  break
                }
                left -= len
                read.add(id)
                if (kind === 'all' && minGrade === 1 && !(id in (labels[q.id] ?? {}))) unjudged++
              }
              if (left <= 0) break
            }
            if (kind === 'all' && minGrade === 1) {
              use.n++
              use.chars += budget - Math.max(0, left)
              use.results += countRead(ranked[n], budget, units, overhead)
              if (left > 0) use.exhausted++
            }
            rs.push(rel.filter((id) => read.has(id)).length / rel.length)
          }
          row.push(minGrade === 1 ? (100 * rs.reduce((a, b) => a + b, 0) / rs.length).toFixed(1) : `(${(100 * rs.reduce((a, b) => a + b, 0) / rs.length).toFixed(1)})`)
        }
      }
      rows.push(row)
      usage.push(`${size.id.padEnd(6)} ${String(budget).padStart(6)}  read ${(100 * use.chars / use.n / budget).toFixed(0)}% of the budget, ${(use.results / use.n).toFixed(1)} results; ranking ran out before the budget in ${use.exhausted}/${use.n} queries`)
    }
  }
  console.log('size   budget  all           posts         transcripts')
  for (const r of [...rows].sort((a, b) => +a[1] - +b[1] || a[0].localeCompare(b[0]))) {
    console.log(`${r[0].padEnd(6)} ${r[1].padStart(6)}  ${r[2].padStart(5)} ${r[3].padEnd(7)} ${r[4].padStart(5)} ${r[5].padEnd(7)} ${r[6].padStart(5)} ${r[7]}`)
  }
  console.log(usage.join('\n'))
  if (unjudged) console.log(`${unjudged} units read were never judged (counted as not relevant): run pool + judge`)
}

// ---- main -------------------------------------------------------------------------------------------

if (import.meta.main) {
  await Deno.mkdir(DIR, { recursive: true })
  const cmd = Deno.args[0]
  const run: Record<string, () => Promise<void>> = { export: exportData, build, queries: makeQueries, embed, pool: makePool, judge, review, step1 }
  if (!run[cmd]) {
    console.error(`usage: deno task corpus <${Object.keys(run).join(' | ')}>`)
    Deno.exit(1)
  }
  await run[cmd]()
}
