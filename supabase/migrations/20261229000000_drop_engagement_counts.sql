-- Stage 2 of 20261215000000 (log 2026-12-15): engagement counts aren't written or read any more, so their columns go.
-- telegram_feed returned telegram_messages.views; without it the return type changes, so the function is dropped and
-- created again. Otherwise as 20261119000000_telegram_gate.sql.
-- telegram_messages.edited goes too: the page's edited mark is only an input of telegram_save_posts, never stored.

drop function if exists public.telegram_feed(timestamptz, int, text[], text, boolean, text, text, boolean);

create function public.telegram_feed(
  p_since         timestamptz,
  p_limit         int,
  p_channels      text[]  default null,
  p_stock         text    default null,
  p_today_first   boolean default false,
  p_us            text    default null,
  p_event         text    default null,
  p_include_noise boolean default false
)
returns table (
  username text, msg_id int, ts timestamptz, text text, forwarded_from text, has_media boolean, links text[],
  stock_codes text[], us_tickers text[], events text[], label text, is_today boolean, in_window int, today int
)
language sql
stable
set search_path = public
as $$
  with bounds as (
    select (date_trunc('day', now() at time zone 'Asia/Seoul') at time zone 'Asia/Seoul') as today_start
  ),
  base as (
    select m.username, m.msg_id, m.ts, m.text, m.forwarded_from, m.has_media, m.links, m.stock_codes,
           m.us_tickers, m.events, m.label, m.ts >= b.today_start as is_today
    from public.telegram_messages m, bounds b
    where m.ts >= p_since
      and (p_channels is null or m.username = any (p_channels))
      and (p_stock is null or m.stock_codes @> array[p_stock])
      and (p_us is null or m.us_tickers @> array[p_us])
      and (p_event is null or m.events @> array[p_event])
      and (p_include_noise or m.label is distinct from 'noise')
  ),
  ranked as (
    select base.*,
           (p_today_first and base.is_today) as first_tier,
           count(*) over (partition by base.username) as in_window,
           count(*) filter (where base.is_today) over (partition by base.username) as today
    from base
  ),
  numbered as (
    select ranked.*,
           row_number() over (partition by ranked.username, ranked.first_tier order by ranked.ts desc, ranked.msg_id desc) as rn
    from ranked
  ),
  picked as (
    select * from numbered
    order by first_tier desc, rn, ts desc, username
    limit p_limit
  )
  select username, msg_id, ts, text, forwarded_from, has_media, links, stock_codes, us_tickers, events, label,
         is_today, in_window::int, today::int
  from picked
  order by ts desc, username, msg_id desc;
$$;

revoke execute on function public.telegram_feed from public, anon, authenticated;
grant execute on function public.telegram_feed to service_role;

alter table public.telegram_messages
  drop column if exists views,
  drop column if exists edited;

alter table public.x_posts
  drop column if exists views,
  drop column if exists likes,
  drop column if exists reposts,
  drop column if exists replies;

notify pgrst, 'reload schema';
