-- YouTube's RSS feed answers 503 to a third of polls every day ~12:00–17:00 KST, from any IP (log 2026-12-27), while
-- the channel's /videos page answers. youtube-ingest now polls every feed every 5 minutes with no backoff, and an hourly
-- sweep (youtube-ingest?mode=pages, job youtube-pages) reads the /videos page of each channel with no successful
-- fetch for an hour, and each new video's watch page for its exact upload time.
--
-- youtube_channels.last_ok_at: the last successful fetch of the channel, from its feed or its page. A channel whose
-- last_ok_at is over an hour old is "unresolved" and is swept.

alter table public.youtube_channels add column if not exists last_ok_at timestamptz;

-- Channels whose feed works now have last_ok_at = their last poll; failing ones are swept at the first sweep
update public.youtube_channels set last_ok_at = last_polled_at where last_ok_at is null and poll_errors = 0;

-- youtube_save_poll (20261210000001) with p_feed: true for a feed poll (as before: resets the feed's poll state),
-- false for the page sweep (leaves the feed's poll state as it is: poll_errors keeps counting the feed's failures).
-- Both set last_ok_at. Same rule for which videos are stored. A new parameter makes a new signature: drop the old one.
drop function if exists public.youtube_save_poll(text, jsonb, text, int);

create or replace function public.youtube_save_poll(
  p_channel text,
  p_entries jsonb,          -- [{ video_id, title, description, published_at }]
  p_title   text default null,  -- the feed's title; null keeps the stored one
  p_first   int default 5,      -- BACKFILL_VIDEOS
  p_feed    boolean default true
)
returns int
language plpgsql
set search_path = public
as $$
declare
  v_oldest timestamptz;
  v_stored int;
begin
  select min(published_at) into v_oldest from youtube_videos where channel_id = p_channel;

  insert into youtube_videos (video_id, channel_id, title, description, published_at)
  select e.video_id, p_channel, e.title, coalesce(e.description, ''), e.published_at
  from jsonb_to_recordset(coalesce(p_entries, '[]'::jsonb))
       as e(video_id text, title text, description text, published_at timestamptz)
  where v_oldest is null or e.published_at >= v_oldest
  order by e.published_at desc
  limit case when v_oldest is null then p_first end  -- null: no limit
  on conflict (video_id) do nothing;
  get diagnostics v_stored = row_count;

  if p_feed then
    update youtube_channels set
      title          = coalesce(p_title, title),
      last_polled_at = now(),
      last_ok_at     = now(),
      last_error     = null,
      poll_errors    = 0
    where channel_id = p_channel;
  else
    update youtube_channels set last_ok_at = now() where channel_id = p_channel;
  end if;

  return v_stored;
end
$$;

revoke execute on function public.youtube_save_poll from public, anon, authenticated;
grant execute on function public.youtube_save_poll to service_role;

notify pgrst, 'reload schema';
