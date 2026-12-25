-- 隨手記帳：有人申請使用時，通知管理者
create extension if not exists pg_net;
create table if not exists public.push_cfg (
  one boolean primary key default true check (one),
  url text not null,
  token text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  pub text, prv jsonb
);
insert into public.push_cfg (url) values ('https://tqjsmgoetskgzfgxhqfi.supabase.co/functions/v1/notify') on conflict do nothing;
create table if not exists public.push_subs (
  endpoint text primary key check (endpoint like 'https://%' and length(endpoint) <= 1000),
  uid uuid not null references auth.users (id) on delete cascade,
  p256dh text not null check (length(p256dh) between 80 and 100),
  auth text not null check (length(auth) between 20 and 30),
  at timestamptz not null default now()
);
alter table public.push_cfg enable row level security;
alter table public.push_subs enable row level security;
revoke all on public.push_cfg, public.push_subs from public, anon, authenticated;
grant select, update on public.push_cfg to service_role;
grant select, delete on public.push_subs to service_role;

-- 叫小程式去發通知。就算發不出去，也不影響申請本身
create or replace function public.lg__push(p jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare c public.push_cfg;
begin
  select * into c from public.push_cfg;
  perform net.http_post(url := c.url, body := p, headers := jsonb_build_object('Content-Type', 'application/json', 'x-token', c.token));
exception when others then null;
end $$;
create or replace function public.lg__asked() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.lg__push(jsonb_build_object('t', 'ask', 'email', new.email));
  return null;
end $$;
drop trigger if exists asked on public.requests;
create trigger asked after insert on public.requests for each row execute function public.lg__asked();

-- 只有管理者能開啟通知。公開鑰匙還沒產生時，先請小程式產生
create or replace function public.lg_push_key() returns text
language plpgsql security definer set search_path = '' as $$
declare k text;
begin
  if not public.lg__admin() then raise exception 'denied'; end if;
  select c.pub into k from public.push_cfg c;
  if k is null then perform public.lg__push('{"t":"init"}'); end if;
  return k;
end $$;
create or replace function public.lg_push_on(p_endpoint text, p_p256dh text, p_auth text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.lg__admin() then raise exception 'denied'; end if;
  insert into public.push_subs (endpoint, uid, p256dh, auth) values (p_endpoint, auth.uid(), p_p256dh, p_auth)
    on conflict (endpoint) do update set uid = excluded.uid, p256dh = excluded.p256dh, auth = excluded.auth, at = now();
  delete from public.push_subs s where s.uid = auth.uid() and s.endpoint not in
    (select x.endpoint from public.push_subs x where x.uid = auth.uid() order by x.at desc limit 10);
end $$;
create or replace function public.lg_push_off(p_endpoint text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'denied'; end if;
  delete from public.push_subs where endpoint = p_endpoint and uid = auth.uid();
end $$;
create or replace function public.lg_push_test(p_endpoint text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.lg__admin() or not exists (select 1 from public.push_subs s where s.endpoint = p_endpoint and s.uid = auth.uid()) then raise exception 'denied'; end if;
  perform public.lg__push(jsonb_build_object('t', 'test', 'endpoint', p_endpoint));
end $$;
-- 小程式要通知誰：現在還是管理者的人
create or replace function public.push_to() returns table (endpoint text, p256dh text, auth text)
language sql stable security definer set search_path = '' as $$
  select s.endpoint, s.p256dh, s.auth from public.push_subs s join public.people p on p.user_id = s.uid
  join public.allowed a on a.email = p.email and a.admin and not a.off;
$$;
revoke all on function public.push_to() from public, anon, authenticated;
grant execute on function public.push_to() to service_role;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as s, p.proname as n from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and (p.proname like 'lg\_push\_%' or p.proname in ('lg__push', 'lg__asked')) loop
    execute format('revoke all on function %s from public, anon, authenticated', f.s);
    if f.n not like 'lg\_\_%' then execute format('grant execute on function %s to authenticated', f.s); end if;
  end loop;
end $$;
