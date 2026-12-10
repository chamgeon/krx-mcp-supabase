-- market-ingest-us's list of mentioned US tickers in one request (log 2026-12-10). It read the us_tickers of every
-- Telegram and X post of the last 90 days (paged, 1,000 rows a request) and then checked them against us_symbols 200
-- at a time: ~17 requests a run, 204 runs a day, each one a ~2.6 KB API log entry. This does the same in SQL.
--
-- Returns one JSON value, not a row per ticker: PostgREST answers at most 1,000 rows (max_rows), and there are ~3,000.
--   { "mentioned": [every ticker in a post since p_since], "listed": [those of them in us_symbols] }
create or replace function public.us_mentioned_tickers(p_since timestamptz)
returns jsonb
language sql
stable
set search_path = public
as $$
  with mentioned as (
    select unnest(us_tickers) as ticker from telegram_messages where ts >= p_since and us_tickers <> '{}'
    union  -- union (not union all) also removes duplicates
    select unnest(us_tickers) from x_posts where ts >= p_since and us_tickers <> '{}'
  )
  select jsonb_build_object(
    'mentioned', coalesce((select jsonb_agg(ticker order by ticker) from mentioned where ticker is not null), '[]'::jsonb),
    'listed',    coalesce((select jsonb_agg(m.ticker order by m.ticker) from mentioned m join us_symbols s on s.ticker = m.ticker), '[]'::jsonb)
  );
$$;

revoke execute on function public.us_mentioned_tickers from public, anon, authenticated;
grant execute on function public.us_mentioned_tickers to service_role;

notify pgrst, 'reload schema';
