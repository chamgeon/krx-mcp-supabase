-- One request per channel poll instead of 3–4 (log 2026-12-10). Every supabase-js request is one API gateway log entry
-- (~2.6 KB); telegram-ingest's ~18k requests a day were 45% of the free plan's 1 GB of log ingestion. syncChannel
-- (functions/_shared/telegram.ts) now collects the posts of all pages it fetched and saves them, with the channel's
-- poll state, in one call to this function. The SQL inside makes no log entries.
--
-- Same writes as before (the separate upserts and the update it replaces):
--   - every post is upserted; a post above p_known (new) is written as it is
--   - a post we already had keeps its stored text when it now parses empty (format change, caption-less edit);
--     its other columns (views, edited, …) refresh. A changed text is gated again (telegram_messages_gate_guard).
--   - the gate's columns and fetched_at are never written here
--   - the channel's poll state is reset as after a successful poll; p_backfill (a pending first-sync backfill) sets
--     backfill_before / _oldest_ts / _since / _pages, as syncChannel did
-- All in one transaction: the posts and the channel's state are saved together or not at all.
create or replace function public.telegram_save_poll(
  p_channel     text,
  p_posts       jsonb,          -- [{ msg_id, ts, text, views, forwarded_from, has_media, links, edited }]
  p_known       int,            -- last_msg_id before this poll (0 for none): posts above it are new
  p_last_msg_id int,            -- newest post id now, null when the channel has none
  p_title       text default null,   -- null keeps the stored title
  p_backfill    jsonb default null   -- { before, oldest_ts, since, pages } when a first sync left a backfill pending
)
returns void
language plpgsql
set search_path = public
as $$
begin
  insert into telegram_messages as m (username, msg_id, ts, text, views, forwarded_from, has_media, links, edited)
  select distinct on (p.msg_id)  -- a post on two pages would fail the upsert ("cannot affect row a second time")
         p_channel, p.msg_id, p.ts, coalesce(p.text, ''), p.views, p.forwarded_from, coalesce(p.has_media, false),
         coalesce(p.links, '{}'), coalesce(p.edited, false)
  from jsonb_to_recordset(coalesce(p_posts, '[]'::jsonb))
       as p(msg_id int, ts timestamptz, text text, views int, forwarded_from text, has_media boolean, links text[], edited boolean)
  order by p.msg_id
  on conflict (username, msg_id) do update set
    ts             = excluded.ts,
    text           = case when excluded.msg_id > p_known or excluded.text <> '' then excluded.text else m.text end,
    views          = excluded.views,
    forwarded_from = excluded.forwarded_from,
    has_media      = excluded.has_media,
    links          = excluded.links,
    edited         = excluded.edited;

  update telegram_channels set
    title              = coalesce(p_title, title),
    last_msg_id        = p_last_msg_id,
    last_polled_at     = now(),
    last_error         = null,
    poll_errors        = 0,
    backfill_before    = case when p_backfill is null then backfill_before else (p_backfill->>'before')::int end,
    backfill_oldest_ts = case when p_backfill is null then backfill_oldest_ts else (p_backfill->>'oldest_ts')::timestamptz end,
    backfill_since     = case when p_backfill is null then backfill_since else (p_backfill->>'since')::timestamptz end,
    backfill_pages     = case when p_backfill is null then backfill_pages else (p_backfill->>'pages')::int end,
    backfill_at        = case when p_backfill is null then backfill_at else now() end
  where username = p_channel;
end
$$;

revoke execute on function public.telegram_save_poll from public, anon, authenticated;
grant execute on function public.telegram_save_poll to service_role;

notify pgrst, 'reload schema';
