-- How people find the app: Apple's Analytics Reports (App Store Discovery and Engagement, App Store
-- Downloads) and a daily App Store keyword rank check.
--
-- `asc-sync` asks Apple once for an ongoing report request (and a one-time snapshot for history),
-- then downloads each new daily report instance and stores its rows here. Apple builds the first
-- reports a day or two after the request. Standard reports cover everyone; Detailed reports add the
-- referring app or website and our campaign tag but drop small groups for privacy, so both are kept
-- (`detail`). Keyword ranks come from Apple's public search API: our position in the first 200
-- results per keyword (null = not in them), with the top three apps for context.

create table appstore.discovery (
  instance text not null,
  report text not null check (report in ('engagement', 'downloads')),
  detail boolean not null,
  day date not null,
  event text not null default '',          -- engagement: Impression / Page view / Tap; downloads: ''
  page_type text not null default '',
  source_type text not null default '',
  source_info text not null default '',    -- detailed only: referring app or website
  campaign text not null default '',       -- detailed only: our ct= tag
  engagement text not null default '',     -- engagement: Get / Open / Share ...; downloads: Download Type
  territory text not null default '',
  counts int not null default 0,
  uniques int
);
create index discovery_day_idx on appstore.discovery (day);
create index discovery_instance_idx on appstore.discovery (instance);

-- Report instances already read, so each is downloaded once.
create table appstore.analytics_instances (
  id text primary key,
  report text not null,
  detail boolean not null,
  day date,
  rows int not null default 0,
  fetched_at timestamptz not null default now()
);

create table appstore.keyword_ranks (
  day date not null,
  keyword text not null,
  country text not null default 'us',
  rank int,
  total int not null default 0,
  top jsonb not null default '[]',
  primary key (day, keyword, country)
);

alter table appstore.discovery enable row level security;
alter table appstore.analytics_instances enable row level security;
alter table appstore.keyword_ranks enable row level security;

-- { requests: [{id, access}], reports: [{id, name}], message, at }
alter table appstore.state add column if not exists analytics jsonb;

-- ---------- Used by the edge function (service role only) ----------
create or replace function public.appstore_discovery_begin() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'done', coalesce((select jsonb_agg(id) from appstore.analytics_instances), '[]'),
    'ranked_today', exists (select 1 from appstore.keyword_ranks where day = (now() at time zone 'America/Los_Angeles')::date),
    'analytics', (select analytics from appstore.state where id = 1));
$$;

-- p: { analytics?: {...}, instances?: [{id, report, detail, day, rows: [...]}], ranks?: [{day, keyword, country, rank, total, top}] }
create or replace function public.appstore_discovery_save(p jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare i jsonb;
begin
  if jsonb_typeof(p->'analytics') = 'object' then
    update appstore.state set analytics = p->'analytics' where id = 1;
  end if;

  -- The ongoing request and the history snapshot can both cover a day: the newest instance read for a
  -- report and day replaces what was stored for it.
  for i in select * from jsonb_array_elements(coalesce(p->'instances', '[]')) loop
    delete from appstore.discovery d where d.instance = i->>'id'
      or (d.report = i->>'report' and d.detail = coalesce((i->>'detail')::boolean, false)
          and d.day in (select distinct (r->>'day')::date from jsonb_array_elements(coalesce(i->'rows', '[]')) r where r->>'day' ~ '^\d{4}-\d{2}-\d{2}$'));
    insert into appstore.discovery (instance, report, detail, day, event, page_type, source_type, source_info, campaign, engagement, territory, counts, uniques)
    select left(i->>'id', 100), i->>'report', coalesce((i->>'detail')::boolean, false), (r->>'day')::date,
      left(coalesce(r->>'event', ''), 40), left(coalesce(r->>'page_type', ''), 60), left(coalesce(r->>'source_type', ''), 60),
      left(coalesce(r->>'source_info', ''), 200), left(coalesce(r->>'campaign', ''), 100), left(coalesce(r->>'engagement', ''), 60),
      left(coalesce(r->>'territory', ''), 8), coalesce((r->>'counts')::int, 0), (r->>'uniques')::int
    from jsonb_array_elements(coalesce(i->'rows', '[]')) r
    where r->>'day' ~ '^\d{4}-\d{2}-\d{2}$' and i->>'report' in ('engagement', 'downloads');
    insert into appstore.analytics_instances (id, report, detail, day, rows)
    values (left(i->>'id', 100), left(i->>'report', 20), coalesce((i->>'detail')::boolean, false),
      case when i->>'day' ~ '^\d{4}-\d{2}-\d{2}$' then (i->>'day')::date end, jsonb_array_length(coalesce(i->'rows', '[]')))
    on conflict (id) do update set rows = excluded.rows, fetched_at = now();
  end loop;

  insert into appstore.keyword_ranks (day, keyword, country, rank, total, top)
  select (k->>'day')::date, left(k->>'keyword', 80), left(coalesce(k->>'country', 'us'), 4), (k->>'rank')::int,
    coalesce((k->>'total')::int, 0), coalesce(k->'top', '[]')
  from jsonb_array_elements(coalesce(p->'ranks', '[]')) k
  where k->>'day' ~ '^\d{4}-\d{2}-\d{2}$' and coalesce(k->>'keyword', '') <> ''
  on conflict (day, keyword, country) do update set rank = excluded.rank, total = excluded.total, top = excluded.top;
end $$;

revoke all on function public.appstore_discovery_begin() from public, anon, authenticated;
revoke all on function public.appstore_discovery_save(jsonb) from public, anon, authenticated;
grant execute on function public.appstore_discovery_begin() to service_role;
grant execute on function public.appstore_discovery_save(jsonb) to service_role;

-- ---------- Read by the admin page ----------
-- For the period: the path from being seen to downloading (impressions, product page views, Get taps,
-- downloads) per source, downloads per source, referring sites and apps, campaign tags, plus since-launch
-- downloads per country and the latest keyword ranks with the rank a week earlier.
create or replace function public.admin_appstore_discovery(p_from timestamptz, p_to timestamptz, p_tz text default 'UTC')
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  d_from date := (p_from at time zone p_tz)::date;
  d_to date := ((p_to - interval '1 second') at time zone p_tz)::date;
  rank_day date := (select max(day) from appstore.keyword_ranks);
begin
  if not analytics.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  return (
    with std as (select * from appstore.discovery where not detail and day between d_from and d_to),
         det as (select * from appstore.discovery where detail and day between d_from and d_to),
    sources as (
      select source_type,
        sum(counts) filter (where report = 'engagement' and event = 'Impression') as impressions,
        sum(coalesce(uniques, counts)) filter (where report = 'engagement' and event = 'Page view' and page_type = 'Product page') as page_views,
        sum(counts) filter (where report = 'engagement' and event = 'Tap' and engagement = 'Get') as get_taps,
        sum(counts) filter (where report = 'downloads' and engagement ilike 'First%') as downloads,
        sum(counts) filter (where report = 'downloads') as all_downloads
      from std group by source_type)
    select jsonb_build_object(
      'state', (select analytics from appstore.state where id = 1),
      'latest', (select max(day) from appstore.discovery),
      'first', (select min(day) from appstore.discovery),
      'instances', (select count(*) from appstore.analytics_instances),
      'sources', (select coalesce(jsonb_agg(to_jsonb(s) order by coalesce(s.downloads, 0) desc, coalesce(s.page_views, 0) desc, coalesce(s.impressions, 0) desc), '[]') from sources s),
      'referrers', (select coalesce(jsonb_agg(r order by r.downloads desc, r.page_views desc), '[]') from (
          select source_type, source_info,
            coalesce(sum(counts) filter (where report = 'downloads'), 0) as downloads,
            coalesce(sum(coalesce(uniques, counts)) filter (where report = 'engagement' and event = 'Page view'), 0) as page_views
          from det where source_info <> '' group by 1, 2 order by 3 desc, 4 desc limit 30) r),
      'campaigns', (select coalesce(jsonb_agg(c order by c.downloads desc, c.page_views desc), '[]') from (
          select campaign,
            coalesce(sum(counts) filter (where report = 'downloads'), 0) as downloads,
            coalesce(sum(coalesce(uniques, counts)) filter (where report = 'engagement' and event = 'Page view'), 0) as page_views
          from det where campaign <> '' group by 1 order by 2 desc, 3 desc limit 30) c),
      'countries_all', (select coalesce(jsonb_agg(c order by c.downloads desc, c.territory), '[]') from (
          select territory, sum(downloads) as downloads from appstore.sales where territory <> '' group by territory having sum(downloads) > 0) c),
      'ranks_day', rank_day,
      'ranks', (select coalesce(jsonb_agg(jsonb_build_object('keyword', k.keyword, 'country', k.country, 'rank', k.rank, 'total', k.total, 'top', k.top,
            'week_ago', (select w.rank from appstore.keyword_ranks w where w.keyword = k.keyword and w.country = k.country and w.day = rank_day - 7),
            'best', (select min(w.rank) from appstore.keyword_ranks w where w.keyword = k.keyword and w.country = k.country))
          order by k.rank nulls last, k.keyword), '[]')
        from appstore.keyword_ranks k where k.day = rank_day))
  );
end $$;
revoke all on function public.admin_appstore_discovery(timestamptz, timestamptz, text) from public, anon;
grant execute on function public.admin_appstore_discovery(timestamptz, timestamptz, text) to authenticated;
