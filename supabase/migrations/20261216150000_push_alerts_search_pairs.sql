-- Phone alerts for the admin (Web Push, no email) and search query/page pairs.
--
-- Alerts: each device that turns them on in admin Settings is stored in analytics.push_subs. A new
-- App Store review (a row inserted into appstore.reviews) or a rise in the star-rating count calls the
-- `notify` edge function through pg_net, which sends the push with the VAPID key from the edge secrets.
--
-- Search: Search Console rows grouped by query and page together (dim 'pair', key 'query<TAB>page'),
-- so the dashboard can say which page ranks for a search.

-- ---------- Devices ----------
create table analytics.push_subs (
  endpoint text primary key,
  p256dh text not null,
  auth text not null,
  user_id uuid,
  label text not null default '',
  created_at timestamptz not null default now(),
  last_ok timestamptz
);
alter table analytics.push_subs enable row level security;

create or replace function public.admin_push_save(p jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not analytics.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  insert into analytics.push_subs (endpoint, p256dh, auth, user_id, label)
  values (left(p->>'endpoint', 1000), left(p->'keys'->>'p256dh', 200), left(p->'keys'->>'auth', 100), auth.uid(), left(coalesce(p->>'label', ''), 80))
  on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth, user_id = excluded.user_id, label = excluded.label;
end $$;

create or replace function public.admin_push_remove(p_endpoint text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not analytics.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  delete from analytics.push_subs where endpoint = p_endpoint;
end $$;

create or replace function public.admin_push_devices() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not analytics.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('endpoint', endpoint, 'label', label, 'created_at', created_at, 'last_ok', last_ok) order by created_at) from analytics.push_subs), '[]');
end $$;

-- For the notify function (service role): every device, and dropping ones the push service rejects.
create or replace function public.push_targets() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('endpoint', endpoint, 'keys', jsonb_build_object('p256dh', p256dh, 'auth', auth))), '[]') from analytics.push_subs;
$$;
create or replace function public.push_result(p_endpoint text, p_ok boolean) returns void
language sql security definer set search_path = '' as $$
  delete from analytics.push_subs where endpoint = p_endpoint and not p_ok;
  update analytics.push_subs set last_ok = now() where endpoint = p_endpoint and p_ok;
$$;

revoke all on function public.admin_push_save(jsonb) from public, anon;
revoke all on function public.admin_push_remove(text) from public, anon;
revoke all on function public.admin_push_devices() from public, anon;
grant execute on function public.admin_push_save(jsonb) to authenticated;
grant execute on function public.admin_push_remove(text) to authenticated;
grant execute on function public.admin_push_devices() to authenticated;
revoke all on function public.push_targets() from public, anon, authenticated;
revoke all on function public.push_result(text, boolean) from public, anon, authenticated;
grant execute on function public.push_targets() to service_role;
grant execute on function public.push_result(text, boolean) to service_role;

-- ---------- Triggers: a new review, or more star ratings ----------
create or replace function appstore.notify(p jsonb) returns void
language sql security definer set search_path = '' as $$
  select net.http_post(
    url := 'https://texlatkkshmbyojkjbnc.supabase.co/functions/v1/notify',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-sync-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'asc_sync_secret')),
    body := p,
    timeout_milliseconds := 30000);
$$;

create or replace function appstore.on_review() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform appstore.notify(jsonb_build_object('kind', 'review', 'rating', new.rating, 'title', new.title, 'body', left(new.body, 200), 'territory', new.territory));
  return new;
end $$;
create trigger reviews_notify after insert on appstore.reviews for each row execute function appstore.on_review();

create or replace function appstore.on_ratings() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce((new.ratings->>'count')::int, 0) > coalesce((old.ratings->>'count')::int, 0) then
    perform appstore.notify(jsonb_build_object('kind', 'rating', 'count', (new.ratings->>'count')::int,
      'added', (new.ratings->>'count')::int - coalesce((old.ratings->>'count')::int, 0), 'avg', (new.ratings->>'avg')::numeric));
  end if;
  return new;
end $$;
create trigger ratings_notify after update of ratings on appstore.state for each row execute function appstore.on_ratings();

-- ---------- Search: query and page together ----------
alter table google.search_rows drop constraint search_rows_dim_check;
alter table google.search_rows add constraint search_rows_dim_check check (dim in ('query', 'page', 'country', 'device', 'pair'));
