-- us_quotes: the latest pre-market or after-hours trade next to the regular-session price. Yahoo's quote() answer
-- carries both (preMarketPrice / postMarketPrice and their times); market-ingest keeps the newer of the two that
-- traded after the regular session's last trade, and clears them (null) when neither did (during the session).
-- From the end of after-hours (20:00 ET) to the start of pre-market (04:00 ET), Korea's daytime, the after-hours
-- price stays, with its time.

alter table public.us_quotes
  add column if not exists ext_session text check (ext_session in ('pre', 'post')),
  add column if not exists ext_price   numeric,
  add column if not exists ext_time    timestamptz;
