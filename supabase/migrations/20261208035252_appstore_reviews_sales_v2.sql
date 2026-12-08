-- App Store side of the App section: customer reviews, star ratings and daily downloads, next to the
-- TestFlight numbers. `asc-sync` reads them from Apple (reviews from the App Store Connect API, daily
-- Sales Summary reports, ratings from the public iTunes lookup) and stores them through
-- public.appstore_save. Reviewer nicknames are not stored.

-- Customer reviews with a written title or text (Apple's API has no star-only ratings), and our reply.
create table appstore.reviews (
  id text primary key,
  created_at timestamptz not null,
  rating int not null check (rating between 1 and 5),
  title text not null default '',
  body text not null default '',
  territory text not null default '',
  reply text not null default '',
  reply_state text not null default '',
  synced_at timestamptz not null default now()
);
create index reviews_created_idx on appstore.reviews (created_at desc);

-- Daily units from the Sales Summary report (Apple's day, Pacific time). Each fetched day also gets a
-- territory '' row of zeros, so a day with no downloads is not asked for again.
create table appstore.sales (
  day date not null,
  territory text not null,
  downloads int not null default 0,
  redownloads int not null default 0,
  updates int not null default 0,
  updated_at timestamptz not null default now(),
  primary key (day, territory)
);
create index sales_day_idx on appstore.sales (day);

alter table appstore.reviews enable row level security;
alter table appstore.sales enable row level security;

-- Average star rating and count per storefront: { at, avg, count, by: { us: { avg, count } } }.
alter table appstore.state add column if not exists ratings jsonb;

-- ---------- Used by the edge function ----------
create or replace function public.appstore_begin(p_trigger text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_id bigint;
begin
  if exists (select 1 from appstore.runs where started_at > now() - interval '60 seconds' and finished_at is null)
     or (p_trigger = 'manual' and exists (select 1 from appstore.runs where started_at > now() - interval '60 seconds')) then
    return jsonb_build_object('run', null);
  end if;
  delete from appstore.runs where started_at < now() - interval '30 days';
  insert into appstore.runs (trigger) values (p_trigger) returning id into v_id;
  return jsonb_build_object('run', v_id,
    'known', coalesce((select jsonb_agg(id) from appstore.feedback where kind = 'crash' or jsonb_array_length(images) > 0), '[]'),
    'sales_days', coalesce((select jsonb_agg(distinct day::text) from appstore.sales where day > current_date - 120), '[]'));
end $$;

-- p also carries: ratings {...}, reviews [{id, created_at, rating, title, body, territory, reply, reply_state}],
-- sales [{day, territory, downloads, redownloads, updates}] (every row of each day it covers).
create or replace function public.appstore_save(p_run bigint, p jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update appstore.state set
    synced_at = now(),
    ok = coalesce((p->>'ok')::boolean, false),
    app = coalesce(p->'app', app),
    groups = case when jsonb_typeof(p->'groups') = 'array' then p->'groups' else groups end,
    builds = case when jsonb_typeof(p->'builds') = 'array' then p->'builds' else builds end,
    ratings = case when jsonb_typeof(p->'ratings') = 'object' then p->'ratings' else ratings end,
    errors = coalesce(p->'errors', '[]')
  where id = 1;

  insert into appstore.points (kind, entity, day, v, updated_at)
  select x->>'kind', left(x->>'entity', 64), (x->>'day')::date, x->'v', now()
  from jsonb_array_elements(coalesce(p->'points', '[]')) x
  where x->>'kind' in ('link', 'build', 'app') and x->>'day' ~ '^\d{4}-\d{2}-\d{2}$'
  on conflict (kind, entity, day) do update set v = excluded.v, updated_at = now();

  insert into appstore.feedback (id, kind, created_at, build_id, build, comment, email, device, os, locale, connection, battery, uptime_ms, images)
  select left(f->>'id', 100), f->>'kind', (f->>'created_at')::timestamptz, left(coalesce(f->>'build_id', ''), 64), left(coalesce(f->>'build', ''), 40),
    left(coalesce(f->>'comment', ''), 4000), left(coalesce(f->>'email', ''), 200), left(coalesce(f->>'device', ''), 80), left(coalesce(f->>'os', ''), 40),
    left(coalesce(f->>'locale', ''), 20), left(coalesce(f->>'connection', ''), 20), (f->>'battery')::int, (f->>'uptime_ms')::bigint,
    coalesce(f->'images', '[]')
  from jsonb_array_elements(coalesce(p->'feedback', '[]')) f
  where f->>'kind' in ('screenshot', 'crash')
  on conflict (id) do update set
    comment = excluded.comment, build = excluded.build,
    images = case when jsonb_array_length(excluded.images) > 0 then excluded.images else appstore.feedback.images end,
    synced_at = now();

  insert into appstore.reviews (id, created_at, rating, title, body, territory, reply, reply_state)
  select left(r->>'id', 100), (r->>'created_at')::timestamptz, (r->>'rating')::int, left(coalesce(r->>'title', ''), 300),
    left(coalesce(r->>'body', ''), 6000), left(coalesce(r->>'territory', ''), 8), left(coalesce(r->>'reply', ''), 6000), left(coalesce(r->>'reply_state', ''), 30)
  from jsonb_array_elements(coalesce(p->'reviews', '[]')) r
  where (r->>'rating')::int between 1 and 5
  on conflict (id) do update set
    rating = excluded.rating, title = excluded.title, body = excluded.body,
    reply = excluded.reply, reply_state = excluded.reply_state, synced_at = now();

  -- A day's report replaces whatever was stored for that day.
  delete from appstore.sales where day in (
    select distinct (s->>'day')::date from jsonb_array_elements(coalesce(p->'sales', '[]')) s where s->>'day' ~ '^\d{4}-\d{2}-\d{2}$');
  insert into appstore.sales (day, territory, downloads, redownloads, updates)
  select (s->>'day')::date, left(coalesce(s->>'territory', ''), 8),
    coalesce((s->>'downloads')::int, 0), coalesce((s->>'redownloads')::int, 0), coalesce((s->>'updates')::int, 0)
  from jsonb_array_elements(coalesce(p->'sales', '[]')) s
  where s->>'day' ~ '^\d{4}-\d{2}-\d{2}$'
  on conflict (day, territory) do update set
    downloads = appstore.sales.downloads + excluded.downloads, redownloads = appstore.sales.redownloads + excluded.redownloads,
    updates = appstore.sales.updates + excluded.updates, updated_at = now();

  update appstore.runs set finished_at = now(), ok = coalesce((p->>'ok')::boolean, false),
    calls = coalesce((p->>'calls')::int, 0), error = left(coalesce(p->>'error', ''), 2000)
  where id = p_run;
end $$;

revoke all on function public.appstore_begin(text) from public, anon, authenticated;
revoke all on function public.appstore_save(bigint, jsonb) from public, anon, authenticated;
grant execute on function public.appstore_begin(text) to service_role;
grant execute on function public.appstore_save(bigint, jsonb) to service_role;

-- ---------- Read by the admin page ----------
-- As before, plus the App Store: downloads, redownloads and updates per day (Apple's sales days, which
-- are already calendar days), App Store button taps on the website, countries, reviews and ratings.
create or replace function public.admin_appstore(p_from timestamptz, p_to timestamptz, p_tz text default 'UTC')
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  d_from date := (p_from at time zone p_tz)::date;
  d_to date := ((p_to - interval '1 second') at time zone p_tz)::date;
begin
  if not analytics.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  return (
    with days as (select generate_series(d_from, d_to, interval '1 day')::date as day),
    link as (
      select day, sum((v->>'viewCount')::int) as views, sum((v->>'acceptedCount')::int) as joined,
        sum((v->>'didNotAcceptCount')::int) as declined, sum((v->>'didNotMeetCriteriaCount')::int) as not_eligible
      from appstore.points where kind = 'link' and day between d_from and d_to group by day),
    build as (
      select day, sum((v->>'installCount')::int) as installs, sum((v->>'sessionCount')::int) as sessions,
        sum((v->>'crashCount')::int) as crashes, sum((v->>'feedbackCount')::int) as feedback
      from appstore.points where kind = 'build' and day between d_from and d_to group by day),
    web as (
      select (e.ts at time zone p_tz)::date as day,
        count(*) filter (where (e.name = 'outbound' and e.target ilike '%testflight.apple.com%') or (e.name = 'store' and e.label ilike '%beta%')) as clicks,
        count(distinct e.visitor) filter (where (e.name = 'outbound' and e.target ilike '%testflight.apple.com%') or (e.name = 'store' and e.label ilike '%beta%')) as people,
        count(*) filter (where e.name = 'outbound' and e.target ilike '%apps.apple.com%') as store_clicks
      from analytics.events e
      where e.ts >= p_from and e.ts < p_to and e.name in ('outbound', 'store')
      group by 1),
    sales as (
      select day, sum(downloads) as downloads, sum(redownloads) as redownloads, sum(updates) as app_updates
      from appstore.sales where day between d_from and d_to group by day),
    rev as (
      select (created_at at time zone p_tz)::date as day, count(*) as reviews
      from appstore.reviews where created_at >= p_from and created_at < p_to group by 1),
    series as (
      select days.day, coalesce(link.views, 0) as views, coalesce(link.joined, 0) as joined, coalesce(link.declined, 0) as declined,
        coalesce(build.installs, 0) as installs, coalesce(build.sessions, 0) as sessions, coalesce(build.crashes, 0) as crashes,
        coalesce(build.feedback, 0) as feedback, coalesce(web.clicks, 0) as web_clicks, coalesce(web.people, 0) as web_people,
        coalesce(web.store_clicks, 0) as store_clicks, coalesce(sales.downloads, 0) as downloads,
        coalesce(sales.redownloads, 0) as redownloads, coalesce(sales.app_updates, 0) as app_updates, coalesce(rev.reviews, 0) as reviews
      from days left join link using (day) left join build using (day) left join web using (day)
        left join sales using (day) left join rev using (day))
    select jsonb_build_object(
      'state', (select to_jsonb(s) - 'id' from appstore.state s where id = 1),
      'series', (select coalesce(jsonb_agg(to_jsonb(series) order by day), '[]') from series),
      'totals', (select jsonb_build_object(
          'views', sum(views), 'joined', sum(joined), 'declined', sum(declined), 'installs', sum(installs), 'sessions', sum(sessions),
          'crashes', sum(crashes), 'feedback', sum(feedback), 'web_clicks', sum(web_clicks), 'web_people', sum(web_people),
          'store_clicks', sum(store_clicks), 'downloads', sum(downloads), 'redownloads', sum(redownloads),
          'app_updates', sum(app_updates), 'reviews', sum(reviews)) from series),
      'declines', (select jsonb_build_object(
          'not_relevant', round(avg((v->>'notRelevantRatio')::numeric) filter (where (v->>'didNotAcceptCount')::int > 0), 3),
          'not_clear', round(avg((v->>'notClearRatio')::numeric) filter (where (v->>'didNotAcceptCount')::int > 0), 3),
          'not_interesting', round(avg((v->>'notInterestingRatio')::numeric) filter (where (v->>'didNotAcceptCount')::int > 0), 3))
        from appstore.points where kind = 'link' and day between d_from and d_to),
      'build_totals', (select coalesce(jsonb_object_agg(entity, t), '{}') from (
          select entity, jsonb_build_object('installs', sum((v->>'installCount')::int), 'sessions', sum((v->>'sessionCount')::int),
            'crashes', sum((v->>'crashCount')::int), 'feedback', sum((v->>'feedbackCount')::int)) as t
          from appstore.points where kind = 'build' group by entity) b),
      'countries', (select coalesce(jsonb_agg(c order by c.downloads desc, c.territory), '[]') from (
          select territory, sum(downloads) as downloads, sum(redownloads) as redownloads, sum(updates) as updates
          from appstore.sales where day between d_from and d_to and territory <> '' group by territory
          having sum(downloads) + sum(redownloads) + sum(updates) <> 0) c),
      'sales_latest', (select max(day) from appstore.sales),
      'downloads_total', (select coalesce(sum(downloads), 0) from appstore.sales),
      'reviews', (select coalesce(jsonb_agg(to_jsonb(r) - 'synced_at' order by r.created_at desc), '[]') from (
          select * from appstore.reviews order by created_at desc limit 60) r),
      'reviews_total', (select count(*) from appstore.reviews),
      'feedback', (select coalesce(jsonb_agg(to_jsonb(f) - 'synced_at' order by f.created_at desc), '[]') from (
          select * from appstore.feedback order by created_at desc limit 60) f),
      'feedback_total', (select count(*) from appstore.feedback),
      'runs', (select coalesce(jsonb_agg(to_jsonb(r) - 'id' order by r.started_at desc), '[]') from (
          select * from appstore.runs order by started_at desc limit 12) r),
      'scheduled', exists (select 1 from cron.job where jobname = 'asc-sync' and active))
  );
end $$;
revoke all on function public.admin_appstore(timestamptz, timestamptz, text) from public, anon;
grant execute on function public.admin_appstore(timestamptz, timestamptz, text) to authenticated;
