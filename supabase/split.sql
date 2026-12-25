-- 隨手記帳：第三步（多人拆帳）。要在 schema、share、push 之後執行
-- 拆帳活動沿用共同帳本的上鎖方式：活動名稱、名單、採買都是加密後的亂碼。
-- 資料庫看得到的是：誰參加哪一場、代碼、誰在什麼時候改了哪一筆。
begin;
alter table public.groups add column if not exists kind text not null default 'book' check (kind in ('book', 'split'));
-- seat：這位成員是名單上的哪一位（只是一個編號，名字是加密的）
alter table public.group_members add column if not exists seat text check (seat ~ '^[A-Za-z0-9_-]{1,40}$');
create unique index if not exists group_members_seat on public.group_members (gid, seat) where left_at is null and seat is not null;
create table if not exists public.group_codes (
  gid uuid primary key references public.groups (id) on delete cascade,
  code text not null unique check (code ~ '^[2-9A-HJ-NP-Z]{4}$'),
  until timestamptz not null
);
create table if not exists public.group_asks (
  gid uuid not null references public.groups (id) on delete cascade,
  uid uuid not null references auth.users (id) on delete cascade,
  code text not null, no boolean not null default false,
  at timestamptz not null default now(),
  primary key (gid, uid)
);
create index if not exists group_asks_uid on public.group_asks (uid);
-- 猜錯代碼的次數，猜太多次要等一小時
create table if not exists public.code_tries (
  uid uuid not null references auth.users (id) on delete cascade,
  at timestamptz not null default now()
);
create index if not exists code_tries_uid on public.code_tries (uid);
do $$ declare t text; begin
  foreach t in array array['group_codes','group_asks','code_tries'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
  end loop;
end $$;

drop function if exists public.lg_sync();
create or replace function public.lg_sync(p_have text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.lg__me(); mail text := public.lg__mail(); ad boolean := public.lg__admin(); o jsonb; h text;
begin
  delete from public.groups g where g.gone_at < now() - interval '7 days'
    and exists (select 1 from public.group_members m where m.gid = g.id and m.uid = u);
  delete from public.group_copies c where c.until < now();
  delete from public.group_codes c where c.until < now();
  o := jsonb_build_object(
    'admin', ad,
    'asks', case when ad then (select count(*) from public.requests r where not r.no) else 0 end,
    'groups', coalesce((select jsonb_agg(jsonb_build_object(
        'id', g.id, 'kind', g.kind, 'owner', g.owner, 'iv', g.iv, 'ct', g.ct, 'rev', g.rev, 'seq', g.seq, 'arch', g.arch, 'gone', g.gone_at, 'k', me.k,
        'mem', (select jsonb_agg(jsonb_build_object('u', m.uid, 'iv', m.iv, 'ct', m.ct, 'key', m.k is not null, 'at', m.at, 'left', m.left_at, 'seat', case when m.left_at is null then m.seat end,
                  'email', case when g.owner = u or m.uid = u then p.email end,
                  'pub', case when m.k is null and m.left_at is null then p.pub end) order by m.at, m.uid)
                from public.group_members m left join public.people p on p.user_id = m.uid where m.gid = g.id),
        'inv', case when g.owner = u then coalesce((select jsonb_agg(jsonb_build_object('email', i.email, 'at', i.at,
                  'st', case when exists (select 1 from public.allowed a where a.email = i.email and not a.off) then 'wait'
                             when exists (select 1 from public.requests r where r.email = i.email and not r.no) then 'ask' else 'no' end) order by i.at)
                from public.group_invites i where i.gid = g.id), '[]'::jsonb) else '[]'::jsonb end)
        || case when g.kind = 'split' and g.owner = u then jsonb_build_object(
          'code', (select jsonb_build_object('c', c.code, 'until', c.until) from public.group_codes c where c.gid = g.id),
          'asks', coalesce((select jsonb_agg(jsonb_build_object('u', a.uid, 'email', p.email, 'pub', p.pub, 'at', a.at) order by a.at, a.uid)
                from public.group_asks a join public.people p on p.user_id = a.uid where a.gid = g.id and not a.no), '[]'::jsonb)) else '{}'::jsonb end order by g.at, g.id)
      from public.groups g join public.group_members me on me.gid = g.id and me.uid = u and me.left_at is null
      where p_have is not null or g.kind = 'book'), '[]'::jsonb),
    'inv', coalesce((select jsonb_agg(jsonb_build_object('gid', i.gid, 'kind', g.kind, 'from', p.email, 'k', i.k, 'iv', g.iv, 'ct', g.ct, 'at', i.at) order by i.at)
      from public.group_invites i join public.groups g on g.id = i.gid and g.gone_at is null left join public.people p on p.user_id = i.by_uid
      where i.email = mail and (p_have is not null or g.kind = 'book')), '[]'::jsonb),
    'wait', coalesce((select jsonb_agg(jsonb_build_object('gid', a.gid, 'code', a.code, 'no', a.no) order by a.at, a.gid)
      from public.group_asks a join public.groups g on g.id = a.gid and g.gone_at is null where a.uid = u and (not a.no or a.at > now() - interval '7 days')), '[]'::jsonb),
    'copies', coalesce((select jsonb_agg(jsonb_build_object('gid', c.gid, 'iv', c.iv, 'ct', c.ct, 'k', c.k, 'until', c.until) order by c.until)
      from public.group_copies c where c.uid = u), '[]'::jsonb));
  -- 和上次一樣就只回一句「沒變」，省流量
  h := md5(o::text);
  if h = p_have then return jsonb_build_object('same', true); end if;
  return o || jsonb_build_object('sig', h);
end $$;

create or replace function public.lg_new(p_gid uuid, p_iv text, p_ct text, p_k jsonb, p_miv text, p_mct text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.lg__me();
begin
  if not exists (select 1 from public.people p where p.user_id = u) then raise exception 'denied'; end if;
  if (select count(*) from public.groups g where g.owner = u and g.kind = 'book') >= 30 then raise exception 'too many'; end if;
  insert into public.groups (id, owner, iv, ct) values (p_gid, u, p_iv, p_ct);
  insert into public.group_members (gid, uid, k, iv, ct) values (p_gid, u, public.lg__key(p_k), p_miv, p_mct);
end $$;

create or replace function public.lg_answer(p_gid uuid, p_yes boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.lg__me(); i public.group_invites; g public.groups;
begin
  select * into g from public.groups where id = p_gid for update;
  delete from public.group_invites x where x.gid = p_gid and x.email = public.lg__mail() returning * into i;
  if i.gid is null then raise exception 'denied'; end if;
  if not p_yes then return; end if;
  if g.gone_at is not null or not exists (select 1 from public.people p where p.user_id = u) then raise exception 'closed'; end if;
  insert into public.group_members (gid, uid, k) values (p_gid, u, i.k)
    on conflict (gid, uid) do update set k = excluded.k, at = now(), left_at = null, iv = null, ct = null, seat = null;
  delete from public.group_asks a where a.gid = p_gid and a.uid = u;
  insert into public.group_log (gid, actor, kind) values (p_gid, u, 'join');
end $$;

create or replace function public.lg_leave(p_gid uuid, p_uid uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__lock(p_gid, false); u uuid := auth.uid(); m public.group_members;
begin
  if p_uid = g.owner or (p_uid <> u and g.owner <> u) then raise exception 'denied'; end if;
  select * into m from public.group_members x where x.gid = p_gid and x.uid = p_uid and x.left_at is null;
  if not found then raise exception 'denied'; end if;
  if m.k is not null and g.kind = 'book' then
    insert into public.group_copies (gid, uid, iv, ct, k, data, until) values (p_gid, p_uid, g.iv, g.ct, m.k, jsonb_build_object(
      'e', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'u', e.author, 'iv', e.iv, 'ct', e.ct)) from public.group_entries e where e.gid = p_gid and e.del is null and not e.gone), '[]'::jsonb),
      'm', (select jsonb_agg(jsonb_build_object('u', x.uid, 'iv', x.iv, 'ct', x.ct)) from public.group_members x where x.gid = p_gid)), now() + interval '7 days')
    on conflict (gid, uid) do update set iv = excluded.iv, ct = excluded.ct, k = excluded.k, data = excluded.data, until = excluded.until;
  end if;
  update public.group_members set left_at = now(), k = null where gid = p_gid and uid = p_uid;
  insert into public.group_log (gid, actor, kind, who) values (p_gid, u, case when p_uid = u then 'leave' else 'kick' end, p_uid);
end $$;

create or replace function public.lg_split(p_gid uuid, p_iv text, p_ct text, p_k jsonb, p_miv text, p_mct text, p_seat text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.lg__me();
begin
  if not exists (select 1 from public.people p where p.user_id = u) then raise exception 'denied'; end if;
  if (select count(*) from public.groups g where g.owner = u and g.kind = 'split') >= 100 then raise exception 'too many'; end if;
  insert into public.groups (id, owner, iv, ct, kind) values (p_gid, u, p_iv, p_ct, 'split');
  insert into public.group_members (gid, uid, k, iv, ct, seat) values (p_gid, u, public.lg__key(p_k), p_miv, p_mct, p_seat);
end $$;

-- 代碼：建立者產生、換新、關掉。7 天後自動失效
create or replace function public.lg_code(p_gid uuid, p_on boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__own(p_gid, true); c text; b bytea; ch text := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
begin
  if g.kind <> 'split' then raise exception 'denied'; end if;
  delete from public.group_codes x where x.gid = p_gid or x.until < now();
  if not p_on then return null; end if;
  for n in 1..20 loop
    b := uuid_send(gen_random_uuid()); c := '';
    for i in 0..3 loop c := c || substr(ch, (get_byte(b, i) & 31) + 1, 1); end loop;
    insert into public.group_codes (gid, code, until) values (p_gid, c, now() + interval '7 days') on conflict do nothing;
    if found then return c; end if;
  end loop;
  raise exception 'busy';
end $$;

-- 用代碼申請加入。這裡只會排隊，要建立者同意才進得去
create or replace function public.lg_join(p_code text) returns text
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.lg__me(); v text := upper(trim(p_code)); g uuid; k boolean;
begin
  if not exists (select 1 from public.people p where p.user_id = u) then raise exception 'denied'; end if;
  perform pg_advisory_xact_lock(hashtextextended(u::text, 7));
  delete from public.code_tries t where t.at < now() - interval '1 hour';
  if (select count(*) from public.code_tries t where t.uid = u) >= 10 then return 'many'; end if;
  select x.gid into g from public.group_codes x join public.groups y on y.id = x.gid and y.gone_at is null where x.code = v and x.until > now();
  if g is null then insert into public.code_tries (uid) values (u); return 'none'; end if;
  if exists (select 1 from public.group_members m where m.gid = g and m.uid = u and m.left_at is null) then return 'in'; end if;
  if exists (select 1 from public.group_invites i where i.gid = g and i.email = public.lg__mail()) then return 'inv'; end if;
  select a.no into k from public.group_asks a where a.gid = g and a.uid = u;
  if found then return case when k then 'no' else 'sent' end; end if;
  if (select count(*) from public.group_asks a where a.uid = u and not a.no) >= 10 then return 'many'; end if;
  if (select count(*) from public.group_asks a where a.gid = g and not a.no) >= 20 then return 'full'; end if;
  insert into public.group_asks (gid, uid, code) values (g, u, v) on conflict do nothing;
  return 'sent';
end $$;
create or replace function public.lg_unask(p_gid uuid) returns void
language sql security definer set search_path = '' as $$
  delete from public.group_asks a where a.gid = p_gid and a.uid = public.lg__me() and not a.no;
$$;
-- 建立者同意或拒絕。同意的同時把鑰匙交給他（用他的公開鑰匙鎖好）
create or replace function public.lg_let(p_gid uuid, p_uid uuid, p_k jsonb, p_yes boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__own(p_gid, true);
begin
  if g.kind <> 'split' or not exists (select 1 from public.group_asks a where a.gid = p_gid and a.uid = p_uid and not a.no) then raise exception 'denied'; end if;
  if not p_yes then update public.group_asks set no = true, at = now() where gid = p_gid and uid = p_uid; return; end if;
  if (select count(*) from public.group_members x where x.gid = p_gid and x.left_at is null) >= 20 then raise exception 'too many'; end if;
  insert into public.group_members (gid, uid, k) values (p_gid, p_uid, public.lg__key(p_k))
    on conflict (gid, uid) do update set k = excluded.k, at = now(), left_at = null, iv = null, ct = null, seat = null;
  delete from public.group_asks a where a.gid = p_gid and a.uid = p_uid;
  delete from public.group_invites i using public.people p where i.gid = p_gid and p.user_id = p_uid and i.email = p.email;
  insert into public.group_log (gid, actor, kind) values (p_gid, p_uid, 'join');
end $$;
-- 選自己是名單上的哪一位。已經有人選了就回 false
create or replace function public.lg_seat(p_gid uuid, p_seat text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare g public.groups := public.lg__lock(p_gid, true);
begin
  if g.kind <> 'split' then raise exception 'denied'; end if;
  if exists (select 1 from public.group_members m where m.gid = p_gid and m.seat = p_seat and m.left_at is null and m.uid <> auth.uid()) then return false; end if;
  update public.group_members set seat = p_seat where gid = p_gid and uid = auth.uid() and k is not null;
  return found;
end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as s, p.proname as n from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname in ('lg_sync', 'lg_new', 'lg_answer', 'lg_leave', 'lg_split', 'lg_code', 'lg_join', 'lg_unask', 'lg_let', 'lg_seat') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.s);
    execute format('grant execute on function %s to authenticated', f.s);
  end loop;
end $$;
commit;
