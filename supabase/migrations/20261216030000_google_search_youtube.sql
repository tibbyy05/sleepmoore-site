-- Google Search Console and YouTube numbers for the admin dashboard, stored by the `google-sync` edge
-- function (a Google service account with read-only access) and read through public.admin_google.
--
-- Search: one row per day for the totals, and one row per day and query / page / country / device,
-- so any date range the dashboard picks can be added up. Google anonymises rare queries, so the
-- query rows add up to less than the day totals; the dashboard says so.
-- YouTube: a daily snapshot of each video's public counters (and the channel's as video_id
-- 'channel'), so growth per day is the difference between two snapshots.
create schema if not exists google;
revoke all on schema google from public, anon, authenticated;

create table google.search_days (
  day date primary key,
  clicks integer not null default 0,
  impressions integer not null default 0,
  position real
);

create table google.search_rows (
  day date not null,
  dim text not null check (dim in ('query', 'page', 'country', 'device')),
  key text not null,
  clicks integer not null default 0,
  impressions integer not null default 0,
  position real,
  primary key (day, dim, key)
);
create index search_rows_dim_day_idx on google.search_rows (dim, day);

create table google.yt_days (
  day date not null,
  video_id text not null,
  views bigint not null default 0,
  likes bigint not null default 0,
  comments bigint not null default 0,
  subscribers bigint,
  primary key (day, video_id)
);

create table google.state (
  id integer primary key default 1 check (id = 1),
  synced_at timestamptz,
  ok boolean not null default false,
  errors jsonb not null default '[]',
  -- sitemaps and the newest day Google has published
  search jsonb not null default '{}',
  -- channel title/thumbnail and the video list (id, title, published, thumbnail, duration, live)
  youtube jsonb not null default '{}'
);
insert into google.state (id) values (1) on conflict do nothing;

alter table google.search_days enable row level security;
alter table google.search_rows enable row level security;
alter table google.yt_days enable row level security;
alter table google.state enable row level security;

-- ---------- Save (service role only) ----------
create or replace function public.google_save(p jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_from date := (p->>'search_from')::date;
  v_to date := (p->>'search_to')::date;
begin
  -- Search rows are replaced for the days Google returned: late data and corrections land.
  if v_from is not null and v_to is not null and p ? 'search_days' then
    delete from google.search_days where day between v_from and v_to;
    insert into google.search_days (day, clicks, impressions, position)
    select (r->>'day')::date, (r->>'clicks')::int, (r->>'impressions')::int, (r->>'position')::real
    from jsonb_array_elements(p->'search_days') r;
    delete from google.search_rows where day between v_from and v_to;
    insert into google.search_rows (day, dim, key, clicks, impressions, position)
    select (r->>'day')::date, r->>'dim', left(r->>'key', 500), (r->>'clicks')::int, (r->>'impressions')::int, (r->>'position')::real
    from jsonb_array_elements(coalesce(p->'search_rows', '[]')) r
    on conflict (day, dim, key) do update set clicks = excluded.clicks, impressions = excluded.impressions, position = excluded.position;
  end if;
  if p ? 'yt_days' then
    insert into google.yt_days (day, video_id, views, likes, comments, subscribers)
    select (r->>'day')::date, r->>'video_id', (r->>'views')::bigint, (r->>'likes')::bigint, (r->>'comments')::bigint, (r->>'subscribers')::bigint
    from jsonb_array_elements(p->'yt_days') r
    on conflict (day, video_id) do update set views = excluded.views, likes = excluded.likes, comments = excluded.comments, subscribers = excluded.subscribers;
  end if;
  update google.state set
    synced_at = now(),
    ok = coalesce((p->>'ok')::boolean, false),
    errors = coalesce(p->'errors', '[]'),
    search = case when p ? 'search' then p->'search' else search end,
    youtube = case when p ? 'youtube' then p->'youtube' else youtube end
  where id = 1;
end $$;

revoke all on function public.google_save(jsonb) from public, anon, authenticated;
grant execute on function public.google_save(jsonb) to service_role;

-- ---------- Read (admins only) ----------
-- p_from inclusive, p_to exclusive, as dates in the owner's time zone (Search Console days are Pacific).
create or replace function public.admin_google(p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_days int := p_to - p_from;
begin
  if not analytics.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  return jsonb_build_object(
    'state', (select to_jsonb(s) - 'id' from google.state s where id = 1),
    'search_latest', (select max(day) from google.search_days),
    'search_series', (
      select coalesce(jsonb_agg(jsonb_build_object('day', d::date, 'clicks', coalesce(x.clicks, 0), 'impressions', coalesce(x.impressions, 0), 'position', x.position) order by d), '[]')
      from generate_series(p_from, p_to - 1, interval '1 day') d
      left join google.search_days x on x.day = d::date),
    'search_totals', (
      select jsonb_build_object('clicks', coalesce(sum(clicks), 0), 'impressions', coalesce(sum(impressions), 0),
        -- Google's average position is weighted by impressions.
        'position', case when sum(impressions) > 0 then round((sum(position * impressions) / sum(impressions))::numeric, 1) end)
      from google.search_days where day >= p_from and day < p_to),
    'search_prev', (
      select jsonb_build_object('clicks', coalesce(sum(clicks), 0), 'impressions', coalesce(sum(impressions), 0),
        'position', case when sum(impressions) > 0 then round((sum(position * impressions) / sum(impressions))::numeric, 1) end)
      from google.search_days where day >= p_from - v_days and day < p_from),
    'search_rows', (
      select coalesce(jsonb_object_agg(dim, rows), '{}') from (
        select dim, jsonb_agg(jsonb_build_object('key', key, 'clicks', clicks, 'impressions', impressions, 'position', position) order by clicks desc, impressions desc) rows
        from (
          select dim, key, sum(clicks)::int clicks, sum(impressions)::int impressions,
            case when sum(impressions) > 0 then round((sum(position * impressions) / sum(impressions))::numeric, 1) end position,
            row_number() over (partition by dim order by sum(clicks) desc, sum(impressions) desc) n
          from google.search_rows where day >= p_from and day < p_to
          group by dim, key) r
        where n <= 100
        group by dim) g),
    -- YouTube: snapshots are dated in UTC and taken at 05:27 and 17:27, so the one dated D holds
    -- the counters at about the end of local day D - 1. Counters at the end of the period and at
    -- its start, per video:
    'yt_now', (
      select coalesce(jsonb_object_agg(video_id, jsonb_build_object('views', views, 'likes', likes, 'comments', comments, 'subscribers', subscribers, 'day', day)), '{}')
      from (select distinct on (video_id) * from google.yt_days where day <= p_to order by video_id, day desc) y),
    'yt_before', (
      select coalesce(jsonb_object_agg(video_id, jsonb_build_object('views', views, 'likes', likes, 'comments', comments, 'subscribers', subscribers, 'day', day)), '{}')
      from (select distinct on (video_id) * from google.yt_days where day <= p_from order by video_id, day desc) y),
    'yt_series', (
      select coalesce(jsonb_agg(jsonb_build_object('day', day, 'views', views, 'subscribers', subscribers) order by day), '[]')
      from google.yt_days where video_id = 'channel' and day >= p_from and day <= p_to),
    'yt_first', (select min(day) from google.yt_days)
  );
end $$;

revoke all on function public.admin_google(date, date) from public, anon;
grant execute on function public.admin_google(date, date) to authenticated;

-- ---------- Schedule: twice a day (Search Console publishes about two days behind) ----------
-- Reuses the asc-sync Vault secret to prove scheduled calls.
select cron.schedule('google-sync', '27 5,17 * * *', $cron$
  select net.http_post(
    url := 'https://texlatkkshmbyojkjbnc.supabase.co/functions/v1/google-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-sync-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'asc_sync_secret')),
    body := '{"trigger":"schedule"}'::jsonb,
    timeout_milliseconds := 120000);
$cron$);
