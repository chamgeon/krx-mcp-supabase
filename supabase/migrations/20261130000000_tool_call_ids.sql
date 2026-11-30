-- Ids that join a tool call to Supabase's logs (supabase/functions/mcp/forward.ts; scripts/cold_report.ts):
--   request_id           the gateway's id for the request this worker handled (sb-request-id)
--   execution_id         the worker that handled it (SB_EXECUTION_ID)
--   landed_request_id    for a forwarded call: the landing request's id (the request Claude sent)
--   landed_execution_id  for a forwarded call: the landing worker
-- The gateway log (function_edge_logs: per-request timings) and the function log ("booted" events) carry the same
-- request_id / execution_id; a request is cold when a boot event has its request_id.
-- Null for calls logged before these columns existed, and locally.
alter table public.tool_calls
  add column if not exists request_id          text,
  add column if not exists execution_id        text,
  add column if not exists landed_request_id   text,
  add column if not exists landed_execution_id text;
