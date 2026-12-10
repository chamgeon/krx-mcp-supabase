-- The gate's name lists in one request (log 2026-12-10). The Telegram and X gates (telegram-ingest/gating.ts) check
-- post text against the KRX stocks of the latest day (~2,800) and the US symbols (~7,400). Read in pages of 1,000 (the
-- API's max_rows), that was 12 requests a load: available_dates, 3 pages of prices, 8 of us_symbols. Workers rarely
-- live long enough for the 6-hour cache, so most gate runs loaded them again: ~2,000 us_symbols requests a day, each
-- a ~2.6 KB API log entry.
--
-- Returns one JSON value (not rows, which the API would cut at 1,000), in the shapes and order the gate used:
--   { "stocks": [{ isu_cd, isu_nm }, …] by isu_cd, "symbols": [{ ticker, name }, …] by ticker }
create or replace function public.gate_lists()
returns jsonb
language sql
stable
set search_path = public
as $$
  with day as (select max(bas_dd) as bas_dd from available_dates)
  select jsonb_build_object(
    'stocks', coalesce((
      select jsonb_agg(jsonb_build_object('isu_cd', p.isu_cd, 'isu_nm', p.isu_nm) order by p.isu_cd)
      from prices p, day where p.bas_dd = day.bas_dd
    ), '[]'::jsonb),
    'symbols', coalesce((
      select jsonb_agg(jsonb_build_object('ticker', s.ticker, 'name', s.name) order by s.ticker)
      from us_symbols s
    ), '[]'::jsonb)
  );
$$;

revoke execute on function public.gate_lists from public, anon, authenticated;
grant execute on function public.gate_lists to service_role;

notify pgrst, 'reload schema';
