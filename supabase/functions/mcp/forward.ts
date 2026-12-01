// Region forwarding. Edge Functions run in the region nearest the caller (Claude's and ChatGPT's servers), while the
// database is in one region (DB_REGION). Every query would then cross continents, ~700 ms per round trip on real calls.
// So a request that lands elsewhere is passed once to this function's copy in DB_REGION (x-region header), which does
// the work next to the database and streams the answer back. Users keep the same URL; changing DB_REGION is a setting.
//
// Never loops: a copy forwards only when it isn't in DB_REGION (SB_REGION is set by Supabase), and never forwards a
// request that was already forwarded (the x-mcp-forwarded marker), even if Supabase didn't honor x-region.

export const FORWARDED_HEADER = 'x-mcp-forwarded'

// Measuring the hop: the landing copy stamps when and where the request landed; the copy that handles it computes
// forward_ms = arrival − landed_at (one way, on two hosts' NTP-synced clocks) and logs it with the tool call.
// FORWARD_MS_HEADER is set only by this function on arrival; a value sent by a caller is always dropped.
export const LANDED_AT_HEADER = 'x-mcp-landed-at'
export const LANDED_IN_HEADER = 'x-mcp-landed-in'
// The caller's User-Agent, carried along: the runtime appends its own to the forwarded request's User-Agent
// ("Claude-User (variant; SupabaseEdgeRuntime/…; ref=…)"), so the handling copy would log a different client.
export const CLIENT_HEADER = 'x-mcp-client'
export const FORWARD_MS_HEADER = 'x-mcp-forward-ms'
const MAX_FORWARD_MS = 60_000 // anything outside ±this is a bad stamp or clock, not a hop

// Ids that join a call to Supabase's logs (scripts/cold_report.ts). The gateway gives every request an id, sent to the
// worker as sb-request-id; each worker has an execution id (SB_EXECUTION_ID). The gateway log (per-request timings)
// and the function log ("booted" events) carry both. A forwarded call has two requests and two workers: the landing
// copy's ids travel in the headers below, and its sb-request-id isn't passed on (the database region's gateway sets
// its own).
export const REQUEST_ID_HEADER = 'sb-request-id'
export const LANDED_REQUEST_ID_HEADER = 'x-mcp-landed-request-id'
export const LANDED_EXECUTION_ID_HEADER = 'x-mcp-landed-execution-id'
const MAX_ID = 64

/** Forward when a target region is configured, this copy runs elsewhere, and the request wasn't forwarded already. */
export function shouldForward(dbRegion: string | undefined, hereRegion: string | undefined, headers: Headers): boolean {
  if (!dbRegion) return false // not configured: local stack, tests
  if (headers.has(FORWARDED_HEADER)) return false
  return hereRegion !== dbRegion
}

// MCP methods the landing copy answers itself. The handler is stateless (a fresh server per request) and these never
// touch the database: they describe the server and its tools, from the same code deployed everywhere. So only the
// requests that run a tool cross to DB_REGION, and a session's start (initialize, initialized, tools/list) doesn't
// pay a hop per request. Anything not listed (tools/call, or a method added later) is forwarded.
const LOCAL_METHODS = new Set(['initialize', 'ping', 'tools/list'])

/**
 * Whether a request body needs DB_REGION: true if any JSON-RPC message in it (a batch is an array) calls a method that
 * isn't answered locally. No body (GET/DELETE), or a body that isn't JSON-RPC, can't run a tool, so it's answered where
 * it landed, with the same error it would get anywhere.
 */
export function needsDbRegion(body: ArrayBuffer | undefined): boolean {
  if (!body || body.byteLength === 0) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(body))
  } catch {
    return false
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed]
  return messages.some((m) => {
    const method = (m as { method?: unknown } | null)?.method
    if (typeof method !== 'string') return false // a response or garbage, not a call
    return !LOCAL_METHODS.has(method) && !method.startsWith('notifications/')
  })
}

/** The same request against the public function URL: path below /mcp and the query string are kept. */
export function forwardUrl(publicMcpUrl: string, requestUrl: string): string {
  const u = new URL(requestUrl)
  const below = u.pathname.match(/\/mcp(\/.*)?$/)?.[1] ?? ''
  return `${publicMcpUrl}${below}${u.search}`
}

/**
 * Request headers for the forwarded call: everything the caller sent (auth, User-Agent, MCP headers), plus the pin,
 * when (`landedAt`, ms since epoch) and where the request landed, and the landing request's and worker's ids.
 */
export function forwardHeaders(
  headers: Headers,
  dbRegion: string,
  landedIn: string | undefined,
  landedAt: number,
  landedExecutionId?: string,
): Headers {
  const h = new Headers(headers)
  h.delete('host')
  h.delete('content-length') // recomputed from the body
  h.set('x-region', dbRegion)
  h.set(FORWARDED_HEADER, '1')
  h.set(LANDED_AT_HEADER, String(landedAt))
  if (landedIn) h.set(LANDED_IN_HEADER, landedIn)
  else h.delete(LANDED_IN_HEADER)
  const client = headers.get('user-agent')
  if (client) h.set(CLIENT_HEADER, client)
  else h.delete(CLIENT_HEADER)
  h.delete(REQUEST_ID_HEADER)
  const landedRequestId = headers.get(REQUEST_ID_HEADER)
  if (landedRequestId) h.set(LANDED_REQUEST_ID_HEADER, landedRequestId)
  else h.delete(LANDED_REQUEST_ID_HEADER)
  if (landedExecutionId) h.set(LANDED_EXECUTION_ID_HEADER, landedExecutionId)
  else h.delete(LANDED_EXECUTION_ID_HEADER)
  return h
}

/**
 * Headers for handling a request that arrived at `arrivedAt`: for a forwarded request, FORWARD_MS_HEADER = the one-way
 * time from the landing copy; otherwise the hop headers are removed, so a caller can't put values in the log.
 */
export function arrivalHeaders(headers: Headers, arrivedAt: number): Headers {
  const h = new Headers(headers)
  h.delete(FORWARD_MS_HEADER)
  const landedAt = Number(h.get(LANDED_AT_HEADER))
  const ms = arrivedAt - landedAt
  if (h.has(FORWARDED_HEADER) && h.get(LANDED_AT_HEADER) && Number.isFinite(ms) && Math.abs(ms) <= MAX_FORWARD_MS) {
    h.set(FORWARD_MS_HEADER, String(Math.round(ms)))
    const landedIn = h.get(LANDED_IN_HEADER)
    if (landedIn) h.set(LANDED_IN_HEADER, landedIn.slice(0, 40))
    const client = h.get(CLIENT_HEADER)
    if (client) h.set(CLIENT_HEADER, client.slice(0, 200))
  } else {
    h.delete(LANDED_AT_HEADER)
    h.delete(LANDED_IN_HEADER)
    h.delete(CLIENT_HEADER)
  }
  // The landing ids are kept for any forwarded request (they don't depend on the clocks), else dropped
  for (const k of [LANDED_REQUEST_ID_HEADER, LANDED_EXECUTION_ID_HEADER]) {
    const v = h.get(k)
    if (h.has(FORWARDED_HEADER) && v) h.set(k, v.slice(0, MAX_ID))
    else h.delete(k)
  }
  return h
}

/** What the log records about the hop, read from headers that went through arrivalHeaders */
export type Hop = { landedIn: string | null; forwardMs: number | null }

export function hopFrom(headers: Headers | undefined): Hop {
  const fwd = headers?.get(FORWARD_MS_HEADER)
  return { landedIn: headers?.get(LANDED_IN_HEADER) ?? null, forwardMs: fwd ? Number(fwd) : null }
}

/** The ids a tool call is logged with, from headers that went through arrivalHeaders; null where unknown (locally) */
export type CallIds = {
  requestId: string | null
  executionId: string | null
  landedRequestId: string | null
  landedExecutionId: string | null
}

export function idsFrom(headers: Headers | undefined, executionId: string | undefined): CallIds {
  return {
    requestId: headers?.get(REQUEST_ID_HEADER)?.slice(0, MAX_ID) || null,
    executionId: executionId?.slice(0, MAX_ID) || null,
    landedRequestId: headers?.get(LANDED_REQUEST_ID_HEADER) || null,
    landedExecutionId: headers?.get(LANDED_EXECUTION_ID_HEADER) || null,
  }
}

/**
 * What a request body asks for, for the log: the JSON-RPC method of each message, with the tool name for a tools/call
 * ("tools/call get_daily_movers"; a batch is comma-separated). Never the arguments. null if it isn't JSON-RPC.
 */
export function rpcSummary(text: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const parts = (Array.isArray(parsed) ? parsed : [parsed]).map((m) => {
    const msg = m as { method?: unknown; params?: { name?: unknown } } | null
    if (typeof msg?.method !== 'string') return 'response'
    const method = msg.method.slice(0, 64)
    const tool = msg.params?.name
    return method === 'tools/call' && typeof tool === 'string' ? `${method} ${tool.slice(0, 64)}` : method
  })
  return parts.length ? parts.join(', ') : null
}

/**
 * The function log line for a forwarded request: `rpc <request id> <summary>` ("-" when there's no id, as locally).
 * The id is in the text because the function log's own request_id is the worker's first request for every line the
 * worker writes (seen 12-01: a worker's 8 rpc lines all carried its boot request's id), so it can't name the request.
 */
export function rpcLine(headers: Headers, text: string): string {
  return `rpc ${idsFrom(headers, undefined).requestId ?? '-'} ${rpcSummary(text) ?? 'not json-rpc'}`
}

/**
 * Response headers to pass back. fetch() already decoded the body, so the encoding and length headers no longer
 * describe it: passing them on would make clients decode twice or cut the stream short.
 */
export function responseHeaders(headers: Headers, handledIn: string | null): Headers {
  const h = new Headers(headers)
  for (const k of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) h.delete(k)
  if (handledIn) h.set('x-mcp-handled-in', handledIn)
  return h
}

/**
 * The client to log (its User-Agent), from headers that went through arrivalHeaders: the one the landing copy saw for
 * a forwarded request, else the request's own User-Agent.
 */
export function clientOf(headers: Headers | undefined): string | null {
  return headers?.get(CLIENT_HEADER) ?? headers?.get('user-agent') ?? null
}
