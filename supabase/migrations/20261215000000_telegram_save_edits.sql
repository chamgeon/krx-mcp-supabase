-- A stored post is written again only when it was edited (log 2026-12-15). Until now every poll upserted every post on
-- the pages it fetched, to refresh views: 1.88M updates on ~7,200 rows. A post over ~2 KB never updated in place (its
-- stored text is compressed or out of line, the new value isn't, so the text compared as changed), and a full page
-- moved the rest: ~470k updates wrote all 7 indexes, the trigram index's pending list filled, and the statement that
-- flushed it ran past the 8 s statement_timeout ("save posts: canceling statement due to statement timeout").
-- Views aren't kept any more (stage 1: no longer written or read; the columns go in a later migration).
--
-- telegram_save_posts: posts above p_known (new), and known posts the page marks edited, reach the upsert; the others
-- aren't touched at all (no conflict check, no row lock). A post already stored is written only when its text changed,
-- so a post edited twice is caught, and an edited one that hasn't changed since is a no-op. A post that parses empty
-- now (a caption removed, an album the parser reads differently) keeps its stored text. A changed text is gated again
-- (telegram_messages_gate_guard). The gate's columns and fetched_at are never written here.
-- Accepted: a text the parser now reads differently without Telegram's edited mark stays as stored.
create or replace function public.telegram_save_posts(
  p_channel text,
  p_posts   jsonb,  -- [{ msg_id, ts, text, forwarded_from, has_media, links, edited }]; other keys (views) are ignored
  p_known   int     -- last_msg_id before this poll (0 for none): posts above it are new
)
returns void
language plpgsql
set search_path = public
as $$
begin
  insert into telegram_messages as m (username, msg_id, ts, text, forwarded_from, has_media, links)
  select distinct on (p.msg_id)  -- a post on two pages would fail the upsert ("cannot affect row a second time")
         p_channel, p.msg_id, p.ts, coalesce(p.text, ''), p.forwarded_from, coalesce(p.has_media, false),
         coalesce(p.links, '{}')
  from jsonb_to_recordset(coalesce(p_posts, '[]'::jsonb))
       as p(msg_id int, ts timestamptz, text text, forwarded_from text, has_media boolean, links text[], edited boolean)
  where p.msg_id > p_known or coalesce(p.edited, false)
  order by p.msg_id
  on conflict (username, msg_id) do update set
    text           = excluded.text,
    forwarded_from = excluded.forwarded_from,
    has_media      = excluded.has_media,
    links          = excluded.links
  where excluded.text <> '' and excluded.text is distinct from m.text;
end
$$;

revoke execute on function public.telegram_save_posts from public, anon, authenticated;
grant execute on function public.telegram_save_posts to service_role;

-- Same signature and channel-state writes as 20261210000000; the posts now go through telegram_save_posts
create or replace function public.telegram_save_poll(
  p_channel     text,
  p_posts       jsonb,
  p_known       int,
  p_last_msg_id int,
  p_title       text default null,
  p_backfill    jsonb default null
)
returns void
language plpgsql
set search_path = public
as $$
begin
  perform telegram_save_posts(p_channel, p_posts, p_known);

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
