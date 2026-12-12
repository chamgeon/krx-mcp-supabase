// Cold/warm report for the mcp function over the last N hours, from production: Supabase's gateway log (per-request
// upstream time), function log ("booted" events, "rpc" lines) and tool_calls, joined by request id.
// See docs/network.html for what each number covers.
//
//   deno task cold-report              # last 24 h
//   deno task cold-report --hours 168  # a week; on 11-30 the logs still went back to the function's start (10-11)
//
// Needs the Supabase CLI, logged in and linked to the project (it runs `supabase logs --remote` and
// `supabase db query --remote --read-only`). Reads only.

const FUNCTION = 'mcp'
const DB_REGION = 'ap-south-1'
const MAX_ROWS = 1000 // the logs API returns at most this many rows per query
const MIN_WINDOW_MS = 10 * 60_000

type LogRow = { id: string; ts_ms: number; event_message: string; log_attributes: Record<string, string | undefined> }

// ---- Supabase CLI ----

async function cli(args: string[]): Promise<unknown> {
  const out = await new Deno.Command('supabase', { args, stdout: 'piped', stderr: 'piped' }).output()
  // Log messages can hold raw control characters, which JSON.parse rejects; outside strings they are only whitespace
  const text = new TextDecoder().decode(out.stdout).replace(/[\u0000-\u001f]/g, ' ')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // stderr alone can be just the CLI's banner (target, update notice): show the start of stdout too
    const stderr = new TextDecoder().decode(out.stderr).trim().slice(0, 500)
    throw new Error(`supabase ${args.slice(0, 2).join(' ')}: not JSON: ${text.trim().slice(0, 300) || '(no output)'}${stderr ? `\nstderr: ${stderr}` : ''}`)
  }
  const err = (parsed as { _tag?: string; error?: { message?: string } })
  if (err?._tag === 'Error') throw new Error(`supabase ${args.slice(0, 2).join(' ')}: ${err.error?.message}`)
  return parsed
}

async function functionId(slug: string): Promise<string> {
  const r = await cli(['functions', 'list', '--output-format', 'json']) as { functions: { slug: string; id: string }[] }
  const f = r.functions.find((f) => f.slug === slug)
  if (!f) throw new Error(`function ${slug} not found`)
  return f.id
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

/** Every log row in [from, to): one query per window of at most 24 h, split further while a window hits the cap */
async function logs(service: string, extra: string[], from: number, to: number): Promise<LogRow[]> {
  const rows: LogRow[] = []
  const step = 6 * 3600_000
  for (let a = from; a < to; a += step) rows.push(...await logWindow(service, extra, a, Math.min(a + step, to)))
  return rows
}

async function logWindow(service: string, extra: string[], from: number, to: number): Promise<LogRow[]> {
  const r = await cli([
    'logs', '--remote', '--service', service, ...extra,
    '--from', iso(from), '--to', iso(to), '--limit', String(MAX_ROWS), '--output-format', 'json',
  ]) as LogRow[]
  if (r.length < MAX_ROWS) return r
  if (to - from <= MIN_WINDOW_MS) {
    console.error(`warning: ${service} ${iso(from)}–${iso(to)} hit ${MAX_ROWS} rows; some may be missing`)
    return r
  }
  const mid = from + Math.floor((to - from) / 2)
  return [...await logWindow(service, extra, from, mid), ...await logWindow(service, extra, mid, to)]
}

type CallRow = {
  tool: string
  ok: boolean
  latency_ms: number | null
  forward_ms: number | null
  request_id: string | null
  landed_request_id: string | null
}

async function toolCalls(from: number, to: number): Promise<CallRow[]> {
  const sql = `select tool, ok, latency_ms, forward_ms, request_id, landed_request_id from public.tool_calls
    where ts >= '${iso(from)}' and ts < '${iso(to)}'`
  // --output-format json: without it the CLI prints a text table in a terminal (JSON only when it detects an agent).
  // The JSON is a plain array then; detected as an agent, it's { rows: [...] } (CLI v3.1).
  const r = await cli(['db', 'query', '--remote', '--read-only', '--output-format', 'json', sql]) as CallRow[] | { rows: CallRow[] }
  return Array.isArray(r) ? r : r.rows
}

// ---- numbers ----

function q(values: number[], p: number): number | null {
  if (!values.length) return null
  const v = [...values].sort((a, b) => a - b)
  return v[Math.min(v.length - 1, Math.floor(v.length * p))]
}
const pp = (v: number[]) => v.length ? `${q(v, 0.5)} / ${q(v, 0.95)}` : '–'
const pct = (n: number, of: number) => of ? `${Math.round((100 * n) / of)}%` : '–'

function table(head: string[], rows: (string | number)[][]) {
  if (!rows.length) return console.log('   (none yet)\n')
  const all = [head, ...rows].map((r) => r.map(String))
  const w = head.map((_, i) => Math.max(...all.map((r) => r[i].length)))
  const line = (r: string[]) => r.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join('  ')
  console.log(line(all[0]))
  console.log(w.map((n) => '-'.repeat(n)).join('  '))
  for (const r of all.slice(1)) console.log(line(r))
  console.log()
}

// ---- report ----

const hoursArg = Deno.args.indexOf('--hours')
const hours = hoursArg >= 0 ? Number(Deno.args[hoursArg + 1]) : 24
if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 90) throw new Error('--hours must be 1–2160 (90 days)')
const to = Date.now()
const from = to - hours * 3600_000

const fid = await functionId(FUNCTION)
const [edge, boots, rpcLines, calls] = await Promise.all([
  logs('function-edge', ['--resource', fid], from, to),
  logs('functions', ['--resource', fid, '--search', 'booted'], from, to),
  logs('functions', ['--resource', fid, '--search', 'rpc '], from, to),
  toolCalls(from, to),
])

const attr = (r: LogRow, k: string) => r.log_attributes[k]
const upstream = (r: LogRow) => Number(attr(r, 'response.headers.x_envoy_upstream_service_time'))
const bootOf = new Map<string, number>() // request id → boot_time (ms) of the worker it started
for (const b of boots) {
  if (!b.event_message.startsWith('booted')) continue
  const rid = attr(b, 'request_id')
  if (rid) bootOf.set(rid, Number(attr(b, 'boot_time')))
}
const edgeOf = new Map<string, LogRow>()
for (const e of edge) {
  const rid = attr(e, 'request_id')
  if (rid) edgeOf.set(rid, e)
}
// request id → method. The id comes from the line's text (`rpc <id> <summary>`, from 12-01): the log's own request_id
// is the worker's first request for every line it writes. Older lines (`rpc <summary>`) can't be matched and are skipped.
const rpcOf = new Map<string, string>()
for (const r of rpcLines) {
  const m = r.event_message.trim().match(/^rpc ([0-9a-f]{8}-[0-9a-f-]{27}) (.+)$/)
  if (m) rpcOf.set(m[1], m[2])
}

console.log(`${FUNCTION}: ${iso(from)} → ${iso(to)} (${hours} h). Milliseconds, p50 / p95.\n`)

// 1. Every request, from the logs alone
console.log('1. Requests by region (gateway log). Cold = the request started its worker (a boot event has its id).')
console.log('   upstream = Envoy x-envoy-upstream-service-time: from handing the request to the worker to its answer.\n')
const groups = new Map<string, { cold: number[]; warm: number[]; boot: number[] }>()
for (const e of edge) {
  const region = attr(e, 'response.headers.x_sb_edge_region') ?? '?'
  const forwarded = attr(e, 'request.headers.x_region') === DB_REGION && region === DB_REGION
  const key = `${region} ${forwarded ? 'forwarded' : 'direct'}`
  const g = groups.get(key) ?? { cold: [], warm: [], boot: [] }
  groups.set(key, g)
  const up = upstream(e)
  const boot = bootOf.get(attr(e, 'request_id') ?? '')
  if (boot !== undefined) g.boot.push(boot)
  if (Number.isFinite(up)) (boot !== undefined ? g.cold : g.warm).push(up)
}
table(
  ['region', 'n', 'cold', 'boot (cold)', 'upstream cold', 'upstream warm'],
  [...groups.entries()]
    .sort((a, b) => (b[1].cold.length + b[1].warm.length) - (a[1].cold.length + a[1].warm.length))
    .map(([k, g]) => {
      const n = g.cold.length + g.warm.length
      return [k, n, `${g.cold.length} (${pct(g.cold.length, n)})`, pp(g.boot), pp(g.cold), pp(g.warm)]
    }),
)

// 2. Tool calls joined to their requests
const withIds = calls.filter((c) => c.request_id)
console.log(`2. Tool calls joined by request id: ${withIds.length} of ${calls.length} rows have ids; ` +
  `${withIds.filter((c) => edgeOf.has(c.request_id!)).length} found in the gateway log.`)
console.log('   handler = latency_ms. Mumbai outside handler = Mumbai upstream − latency_ms (warm: token check and MCP parse;')
console.log('   cold: also pre-boot and boot). landing − Mumbai = landing upstream − Mumbai upstream (landing worker, both')
console.log('   crossings; cold: its pre-boot and boot).\n')
type Joined = CallRow & { mumbaiCold: boolean; landingCold: boolean | null; outside: number | null; twoRegion: number | null; mumbaiUp: number | null }
const joined: Joined[] = withIds.flatMap((c) => {
  const m = edgeOf.get(c.request_id!)
  if (!m) return []
  const l = c.landed_request_id ? edgeOf.get(c.landed_request_id) : undefined
  const mUp = upstream(m)
  const lUp = l ? upstream(l) : NaN
  return [{
    ...c,
    mumbaiCold: bootOf.has(c.request_id!),
    landingCold: c.landed_request_id ? bootOf.has(c.landed_request_id) : null,
    mumbaiUp: Number.isFinite(mUp) ? mUp : null,
    outside: Number.isFinite(mUp) && c.latency_ms != null ? mUp - c.latency_ms : null,
    twoRegion: Number.isFinite(lUp) && Number.isFinite(mUp) ? lUp - mUp : null,
  }]
})
const nums = (rows: Joined[], f: (r: Joined) => number | null) => rows.map(f).filter((v): v is number => v != null)
const combos: [string, (r: Joined) => boolean][] = [
  ['landing warm, Mumbai warm', (r) => r.landingCold === false && !r.mumbaiCold],
  ['landing cold, Mumbai warm', (r) => r.landingCold === true && !r.mumbaiCold],
  ['landing warm, Mumbai cold', (r) => r.landingCold === false && r.mumbaiCold],
  ['landing cold, Mumbai cold', (r) => r.landingCold === true && r.mumbaiCold],
  ['not forwarded, warm', (r) => r.landingCold === null && !r.mumbaiCold],
  ['not forwarded, cold', (r) => r.landingCold === null && r.mumbaiCold],
]
table(
  ['workers', 'n', 'handler', 'forward_ms', 'Mumbai outside handler', 'landing − Mumbai'],
  combos.map(([label, f]) => {
    const rows = joined.filter(f)
    return [label, rows.length, pp(nums(rows, (r) => r.latency_ms)), pp(nums(rows, (r) => r.forward_ms)),
      pp(nums(rows, (r) => r.outside)), pp(nums(rows, (r) => r.twoRegion))]
  }).filter((r) => r[1] !== 0),
)

// 3. Per tool, Mumbai worker cold vs warm
console.log('3. Per tool (Mumbai worker): handler and Mumbai upstream, cold vs warm.\n')
const tools = [...new Set(joined.map((r) => r.tool))]
table(
  ['tool', 'n', 'cold', 'handler cold', 'handler warm', 'upstream cold', 'upstream warm'],
  tools.map((t) => {
    const rows = joined.filter((r) => r.tool === t)
    const cold = rows.filter((r) => r.mumbaiCold)
    const warm = rows.filter((r) => !r.mumbaiCold)
    return [t, rows.length, pct(cold.length, rows.length),
      pp(nums(cold, (r) => r.latency_ms)), pp(nums(warm, (r) => r.latency_ms)),
      pp(nums(cold, (r) => r.mumbaiUp)), pp(nums(warm, (r) => r.mumbaiUp))]
  }).sort((a, b) => Number(b[1]) - Number(a[1])),
)

// 4. Forwarded requests that left no tool_calls row
const logged = new Set(withIds.map((c) => c.request_id))
const firstLogged = Math.min(...edge.filter((e) => logged.has(attr(e, 'request_id') ?? '')).map((e) => e.ts_ms))
const orphans = edge.filter((e) =>
  attr(e, 'response.headers.x_sb_edge_region') === DB_REGION && attr(e, 'request.headers.x_region') === DB_REGION &&
  e.ts_ms >= firstLogged && !logged.has(attr(e, 'request_id') ?? '')
)
console.log(`4. Forwarded requests with no tool_calls row (since the first call logged with ids): ${orphans.length}` +
  (Number.isFinite(firstLogged) ? '' : ' (no call has ids yet)'))
const byMethod = new Map<string, { n: number; cold: number }>()
for (const o of orphans) {
  const rid = attr(o, 'request_id') ?? ''
  const m = rpcOf.get(rid) ?? '(no rpc line)'
  const g = byMethod.get(m) ?? { n: 0, cold: 0 }
  g.n++
  if (bootOf.has(rid)) g.cold++
  byMethod.set(m, g)
}
if (byMethod.size) {
  console.log()
  table(['method', 'n', 'started a worker'], [...byMethod.entries()].sort((a, b) => b[1].n - a[1].n).map(([m, g]) => [m, g.n, g.cold]))
}
