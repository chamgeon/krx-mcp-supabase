-- youtube-ingest in fewer requests (log 2026-12-10): each supabase-js request is one ~2.6 KB API gateway log entry, and
-- youtube-ingest made ~7k a day (3–4 per channel per run, one per transcript). Like telegram_save_poll
-- (20261210000000), these do in one call what took several; the SQL inside makes no log entries.

-- One channel poll (pollChannel, functions/_shared/youtube.ts): stores the feed's new videos and resets the channel's
-- poll state, in one transaction. Same rule as before (it was entriesToStore in TypeScript):
--   - a channel with no videos stored yet (first poll) keeps only its newest p_first
--   - later polls keep the videos at least as new as the oldest one stored (older ones are never filled in)
--   - a video already stored, under any channel, is left as it is
-- p_entries are the feed's videos without Shorts. Returns how many videos were stored.
create or replace function public.youtube_save_poll(
  p_channel text,
  p_entries jsonb,          -- [{ video_id, title, description, published_at }]
  p_title   text default null,  -- the feed's title; null keeps the stored one
  p_first   int default 5       -- BACKFILL_VIDEOS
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

  update youtube_channels set
    title          = coalesce(p_title, title),
    last_polled_at = now(),
    last_error     = null,
    poll_errors    = 0
  where channel_id = p_channel;

  return v_stored;
end
$$;

-- Transcript outcomes for a batch of videos (transcriptBatch): one call per actor call instead of one update per
-- video. Each row as outcomeOf decided it:
--   ok:                    transcript, segments, lang, auto, duration (null keeps the stored one); error cleared
--   pending/none/failed:   error (cut to 500 characters); next_attempt_at when retried later (null keeps it)
--   every row:             attempts (already counted up)
create or replace function public.youtube_save_transcripts(p_rows jsonb)
returns void
language sql
set search_path = public
as $$
  update youtube_videos v set
    transcript_status = r.status,
    attempts          = r.attempts,
    transcript        = case when r.status = 'ok' then r.transcript else v.transcript end,
    segments          = case when r.status = 'ok' then r.segments else v.segments end,
    transcript_lang   = case when r.status = 'ok' then r.lang else v.transcript_lang end,
    transcript_auto   = case when r.status = 'ok' then r.auto else v.transcript_auto end,
    duration_seconds  = case when r.status = 'ok' then coalesce(r.duration, v.duration_seconds) else v.duration_seconds end,
    transcribed_at    = case when r.status = 'ok' then now() else v.transcribed_at end,
    last_error        = case when r.status = 'ok' then null else left(r.error, 500) end,
    next_attempt_at   = coalesce(r.next_attempt_at, v.next_attempt_at)
  from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as r(
    video_id text, status text, attempts int, transcript text, segments jsonb, lang text, auto boolean,
    duration int, error text, next_attempt_at timestamptz
  )
  where v.video_id = r.video_id;
$$;

revoke execute on function public.youtube_save_poll from public, anon, authenticated;
grant execute on function public.youtube_save_poll to service_role;
revoke execute on function public.youtube_save_transcripts from public, anon, authenticated;
grant execute on function public.youtube_save_transcripts to service_role;

notify pgrst, 'reload schema';
